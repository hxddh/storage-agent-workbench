import type { Page } from '@playwright/test'
import {
  browse,
  bucket,
  expect,
  fail,
  focusInside,
  inspector,
  patchJson,
  row,
  test,
} from './fixtures'

const dialog = (page: Page) => page.getByRole('dialog')
const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

test('a failed bucket list shows the reason, and Reconnect loads it', async ({
  page,
  open,
  expectFailure,
}) => {
  expectFailure(/api\/buckets/)
  await fail(page, '**/api/buckets**', 'Simulated: the key was refused')
  // open() waits for the demo bucket, which cannot load yet.
  const opened = open()
  const error = page.getByTestId('conn-error-sandbox')
  await expect(error).toContainText('Simulated: the key was refused')
  await expect(page.locator('aside').getByText('暂无可见存储桶')).toHaveCount(0)
  await page.unroute('**/api/buckets**')
  await error.getByRole('button', { name: '重新连接' }).click()
  await expect(bucket(page, 'prod-datalake')).toBeVisible()
  await expect(error).toHaveCount(0)
  await bucket(page, 'prod-datalake').click()
  await opened
})

test('tells people with old data where it is', async ({ page, open }) => {
  await patchJson(page, '**/api/state', (state) => {
    state.legacyHome = '/home/someone/.old-workbench'
  })
  await open()
  await expect(page.getByTestId('legacy-notice')).toContainText('/home/someone/.old-workbench')
})

test('says nothing about old data when there is none', async ({ page, open }) => {
  await open()
  await expect(page.getByTestId('legacy-notice')).toHaveCount(0)
})

const LANGUAGES = {
  zh: {
    nav: ['文件', '洞察', '治理'],
    space: '精确全量',
    audit: '条建议',
    config: '桶配置',
    policy: '存储桶策略 (Bucket Policy JSON)',
    changes: '还没有任何修改',
  },
  en: {
    nav: ['Files', 'Insights', 'Guard'],
    space: 'Exact',
    audit: 'suggestion',
    config: 'Bucket Config',
    policy: 'Bucket Policy JSON',
    changes: 'No changes yet',
  },
} as const

for (const lang of ['zh', 'en'] as const) {
  test(`all main views work in ${lang}`, async ({ page, open }) => {
    const text = LANGUAGES[lang]
    const nav = (i: number) => page.locator('nav').getByRole('button', { name: text.nav[i] })
    await open({ lang })
    await nav(1).click()
    await expect(page.locator('main').getByText(text.space, { exact: true })).toBeVisible()
    await nav(2).click()
    await expect(page.getByTestId('audit-count')).toContainText(text.audit)
    await page.locator('main header:visible').getByRole('button', { name: text.config }).click()
    await expect(page.getByLabel(text.policy)).toBeVisible()
    if (lang === 'en') expect(await page.locator('body').innerText()).not.toMatch(/[㐀-鿿]{2,}/)
    await page.getByTestId('open-changes').click()
    await expect(page.getByTestId('changes-modal')).toContainText(text.changes)
    await page.keyboard.press('Escape')
    await nav(0).click()
    await browse(page, 'reports', 'storage-cost-summary.csv')
    await expect(inspector(page)).toContainText('storage-cost-summary.csv')
    if (lang === 'en') expect(await page.locator('main').innerText()).not.toMatch(/[㐀-鿿]/)
  })
}

test('the language can be switched and is remembered', async ({ page, open }) => {
  await open()
  await page.getByTitle('切换语言').click()
  await expect(page.locator('nav').getByRole('button', { name: 'Files' })).toBeVisible()
  await page.reload()
  await expect(page.locator('nav').getByRole('button', { name: 'Files' })).toBeVisible()
})

test('the palette keeps the keyboard to itself', async ({ page, open }) => {
  await open()
  await page.keyboard.press('ControlOrMeta+k')
  const input = dialog(page).getByRole('textbox')
  await expect(input).toBeFocused()
  await page.keyboard.press('ControlOrMeta+2')
  for (const key of ['Shift+Tab', 'Tab', 'Tab']) {
    await page.keyboard.press(key)
    expect(await focusInside(page, '[role="dialog"]'), key).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
  await expect(row(page, 'events')).toBeVisible()
})

test('a palette command runs with the arrow keys and Enter', async ({ page, open }) => {
  await open()
  await page.keyboard.press('ControlOrMeta+k')
  await dialog(page).getByRole('textbox').fill('视图')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(dialog(page)).toHaveCount(0)
  await expect(page.getByText('精确全量')).toBeVisible()
})

test('shortcuts switch views, but not behind a dialog', async ({ page, open }) => {
  await open()
  await page.keyboard.press('ControlOrMeta+Comma')
  await expect(dialog(page)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+4')
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
  await expect(row(page, 'events')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+4')
  await expect(page.getByTestId('audit-count')).toBeVisible()
})

test('focus stays inside the settings and connection dialogs', async ({ page, open }) => {
  await open()
  for (const key of ['ControlOrMeta+Comma', 'ControlOrMeta+n']) {
    await page.keyboard.press(key)
    await expect(dialog(page)).toBeVisible()
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(i < 15 ? 'Tab' : 'Shift+Tab')
      expect(await focusInside(page, '[role="dialog"]')).toBe(true)
    }
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
  }
})

test('a failed model test shows the hint', async ({ page, open }) => {
  await page.route('**/api/test-model', (route) =>
    route.fulfill({ json: { ok: false, error: 'HTTP 401', hint: 'Check the key' } }),
  )
  await open()
  await page.keyboard.press('ControlOrMeta+Comma')
  await dialog(page).getByRole('button', { name: '验证连通性' }).click()
  await expect(dialog(page).getByText('HTTP 401 — Check the key')).toBeVisible()
})

test('the model is picked from what the provider offers', async ({ page, open }) => {
  await patchJson(page, '**/api/state', (state) => {
    state.modelSettings = {
      provider: 'anthropic',
      model: 'claude-old',
      baseUrl: '',
      keySource: 'saved',
    }
    state.savedKeys = ['anthropic']
  })
  const asked: string[] = []
  await page.route('**/api/test-model', (route) => {
    const { provider, apiKey } = route.request().postDataJSON()
    asked.push(`${provider} ${apiKey ?? ''}`.trim())
    const json =
      provider === 'openai'
        ? { ok: true, models: ['gpt-9-luna', 'gpt-9-sol'], defaultModel: 'gpt-9-sol' }
        : { ok: true, models: ['claude-sonnet-9'], defaultModel: 'claude-sonnet-9' }
    return route.fulfill({ json })
  })
  await open()
  await page.keyboard.press('ControlOrMeta+Comma')
  // A saved model that is gone stays visible, with a warning, until another one is chosen.
  const model = dialog(page).getByLabel('模型', { exact: true })
  await expect(model).toHaveValue('claude-old')
  await expect(dialog(page).getByTestId('model-gone')).toBeVisible()
  await model.selectOption('claude-sonnet-9')
  await expect(dialog(page).getByTestId('model-gone')).toHaveCount(0)
  // Another provider: nothing is asked before its key is complete.
  await dialog(page).getByRole('button', { name: 'OpenAI', exact: true }).click()
  const key = dialog(page).locator('input[type="password"]')
  await key.fill('new-key')
  await key.blur()
  await expect(model).toHaveValue('gpt-9-sol')
  expect(asked).toEqual(['anthropic', 'openai new-key'])
  await model.selectOption({ label: '输入其他名称…' })
  await expect(dialog(page).getByPlaceholder('模型 ID')).toHaveValue('gpt-9-sol')
})

test('the model form shows the real settings and asks for a key for a new address', async ({
  page,
  open,
}) => {
  await patchJson(page, '**/api/state', (state) => {
    state.modelSettings = {
      provider: 'compatible',
      model: 'my-model',
      baseUrl: 'https://one.example.com/v1',
      keySource: 'saved',
    }
    state.savedKeys = ['compatible https://one.example.com']
  })
  await open()
  await page.keyboard.press('ControlOrMeta+Comma')
  await expect(dialog(page).getByPlaceholder('模型 ID')).toHaveValue('my-model')
  const address = dialog(page).getByPlaceholder(/Base URL/)
  await expect(address).toHaveValue('https://one.example.com/v1')
  const save = dialog(page).getByRole('button', { name: /保存/ }).last()
  await expect(save).toBeEnabled()
  await address.fill('https://two.example.com/v1')
  await expect(dialog(page).getByTestId('model-needs-key')).toBeVisible()
  await expect(save).toBeDisabled()
  await dialog(page).locator('input[type="password"]').fill('another-key')
  await expect(save).toBeEnabled()
})

test('BOS is marked as experimental, and its HTTP regions as such', async ({ page, open }) => {
  await open()
  await page.keyboard.press('ControlOrMeta+n')
  await dialog(page).getByPlaceholder('连接名称').fill('mine')
  await dialog(page).getByRole('button', { name: /BOS/ }).click()
  // A name that was typed stays.
  await expect(dialog(page).getByPlaceholder('连接名称')).toHaveValue('mine')
  await expect(dialog(page).getByText(/试验性支持/)).toBeVisible()
  await expect(dialog(page).getByTestId('http-only')).toHaveCount(0)
  await dialog(page).locator('input[list="region-suggestions"]').fill('fwh')
  await expect(dialog(page).getByTestId('http-only')).toBeVisible()
})

test('a reload comes back to the same folder and view', async ({ page, open }) => {
  await open()
  await browse(page, 'reports')
  await expect(row(page, 'storage-cost-summary.csv')).toBeVisible()
  await page.reload()
  await expect(row(page, 'storage-cost-summary.csv')).toBeVisible()
  await page.locator('nav').getByRole('button', { name: '治理' }).click()
  await expect(page.getByTestId('audit-count')).toBeVisible()
  await page.reload()
  await expect(page.getByTestId('audit-count')).toBeVisible()
})

test('looks for updates only when asked', async ({ page, open }) => {
  let checks = 0
  await page.route('**/api/update-check**', (route) => {
    checks += 1
    return route.fulfill({
      json: {
        currentVersion: '1.0.0',
        latestVersion: '99.0.0',
        updateAvailable: true,
        releaseUrl: 'https://example.com/releases/v99.0.0',
        enabled: false,
        checked: true,
      },
    })
  })
  await open()
  await page.keyboard.press('ControlOrMeta+Comma')
  expect(checks).toBe(0)
  await dialog(page).getByRole('button', { name: '立即检查更新' }).click()
  await expect(dialog(page).getByRole('link', { name: /v99\.0\.0/ })).toBeVisible()
  expect(checks).toBe(1)
})

test('reports a finished download', async ({ page, open }) => {
  await open()
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('sagent:download-done', { detail: { ok: true, fileName: 'report.csv' } }),
    ),
  )
  await expect(page.getByText('已保存到下载：report.csv')).toBeVisible()
})

test('removing the open connection goes back to the default one', async ({ page, api, open }) => {
  await api.post('/api/connections', {
    name: 'temp',
    provider: 's3-compatible',
    region: 'us-east-1',
    endpoint: 'http://127.0.0.1:9',
    accessKeyId: 'not-a-real-key',
    secretAccessKey: 'not-a-real-secret',
  })
  await page.route('**/api/buckets?conn=temp', (route) =>
    route.fulfill({ json: { buckets: [{ name: 'temp-bucket' }] } }),
  )
  await page.route('**/api/objects?conn=temp**', (route) =>
    route.fulfill({
      json: { bucket: 'temp-bucket', prefix: '', folders: [], objects: [], truncated: false },
    }),
  )
  const title = (name: string) => page.locator('main header:visible').getByTitle(name)
  await page.route('**/api/state', async (route) => {
    // Keep the demo as the default, so open() finds it.
    const response = await route.fetch()
    const json = await response.json()
    for (const c of json.connections) c.isDefault = c.id === 'sandbox'
    await route.fulfill({ response, json })
  })
  await open()
  const line = page.locator('aside div.group').filter({ hasText: 'temp' })
  await line.getByRole('button', { name: 'temp' }).click()
  await bucket(page, 'temp-bucket').click()
  await expect(title('temp-bucket')).toBeVisible()
  await line.hover()
  await line.getByTitle('移除连接').click()
  await line.getByRole('button', { name: '移除', exact: true }).click()
  await expect(title('prod-datalake')).toBeVisible()
  await expect(bucket(page, 'temp-bucket')).toHaveCount(0)
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('no view is wider than the screen', async ({ page, open }) => {
    await open()
    expect(await overflow(page)).toBeLessThanOrEqual(0)
    for (const [tab, text] of [
      ['治理', /条建议/],
      ['洞察', '精确全量'],
      ['首页', '所有桶'],
    ] as const) {
      await page.locator('main header:visible button').first().click()
      await page.locator('nav').getByRole('button', { name: tab }).click()
      await expect(page.locator('main').getByText(text).first()).toBeVisible()
      await expect(page.locator('nav')).toHaveCount(0)
      expect(await overflow(page), tab).toBeLessThanOrEqual(0)
    }
  })

  test('search and row actions are within reach', async ({ page, open }) => {
    await open()
    await page.getByRole('button', { name: '搜索对象' }).click()
    await expect(page.locator('main input[placeholder*="过滤"]').last()).toBeInViewport()
    await page.getByRole('button', { name: '更多操作' }).click()
    await expect(page.getByRole('button', { name: '新建目录' })).toBeInViewport()
    await page.getByRole('button', { name: '更多操作' }).click()
    await browse(page, 'reports')
    await row(page, 'storage-cost-summary.csv').getByRole('button', { name: '对象操作' }).click()
    await expect(page.getByRole('menu').getByRole('menuitem', { name: '下载' })).toBeInViewport()
  })
})

test('on a tablet the agent lies over the files instead of squeezing them', async ({
  page,
  open,
}) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await open()
  const before = await page.locator('main').boundingBox()
  await page.keyboard.press('ControlOrMeta+l')
  await expect(page.locator('[data-agent-panel="true"]')).toBeVisible()
  expect((await page.locator('main').boundingBox())!.width).toBe(before!.width)
})
