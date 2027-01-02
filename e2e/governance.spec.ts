import type { Page } from '@playwright/test'
import {
  browse,
  bucket,
  changeDialog,
  command,
  expect,
  fail,
  nav,
  openGovernance,
  patchJson,
  test,
} from './fixtures'

const BUCKET = 'prod-datalake'
const policy = (page: Page) => page.getByLabel('桶策略', { exact: true })
const cors = (page: Page) => page.getByLabel('跨域规则', { exact: true })
const savePolicy = (page: Page) => page.getByRole('button', { name: '保存策略' })
const DRAFT = '{"Version":"2012-10-17","Statement":[]}'

test.beforeEach(({ open }) => open())

test('saves a policy after showing the diff', async ({ page, api }) => {
  await openGovernance(page, 'config')
  await expect(savePolicy(page)).toBeDisabled()
  await policy(page).fill('')
  await savePolicy(page).click()
  await expect(changeDialog(page).getByTestId('change-diff')).toContainText('LegacyPartnerRead')
  await page.getByTestId('change-confirm').click()
  await expect(page.getByText('已完成: 修改桶策略')).toBeVisible()
  await expect(savePolicy(page)).toBeDisabled()
  await expect(policy(page)).toHaveValue('')
  expect((await api.config(BUCKET)).policy).toBeNull()
})

test('Cancel keeps the draft and writes nothing', async ({ page, api }) => {
  await openGovernance(page, 'config')
  await policy(page).fill('')
  await savePolicy(page).click()
  await changeDialog(page).getByRole('button', { name: '取消' }).click()
  await expect(policy(page)).toHaveValue('')
  await page.getByRole('button', { name: '放弃修改' }).click()
  await expect(policy(page)).toHaveValue(/LegacyPartnerRead/)
  expect((await api.config(BUCKET)).policy).not.toBeNull()
})

test('a setting that someone else changed is not overwritten', async ({
  page,
  api,
  expectFailure,
}) => {
  expectFailure(/^409 POST .*\/api\/changes$/)
  await openGovernance(page, 'config')
  await policy(page).fill('')
  const theirs = {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'TheirRule',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:GetObject',
        Resource: `arn:aws:s3:::${BUCKET}/secret/*`,
      },
    ],
  }
  const { versions } = await api.config(BUCKET)
  await api.change(BUCKET, {
    type: 'config',
    section: 'policy',
    value: theirs,
    baseVersion: versions.policy,
  })
  await savePolicy(page).click()
  await expect(page.getByText(/在你打开之后被改过/)).toBeVisible()
  await expect(changeDialog(page)).toHaveCount(0)
  await expect(policy(page)).toHaveValue('')
  expect((await api.config(BUCKET)).policy?.Statement[0]?.Sid).toBe('TheirRule')
})

test('a section that could not be read cannot be edited or saved', async ({ page }) => {
  await patchJson(page, '**/api/governance?**', (gov) => {
    gov.unreadableSections = ['policy']
    gov.policy = null
    delete gov.versions.policy
  })
  await openGovernance(page, 'config')
  await expect(page.getByText('无法读取，不能编辑')).toHaveCount(1)
  await expect(policy(page)).not.toBeEditable()
  await expect(savePolicy(page)).toBeDisabled()
  // The sections that were read still can.
  await expect(cors(page)).toBeEditable()
})

test('an incomplete audit says what is missing', async ({ page }) => {
  await patchJson(page, '**/api/audit', (audit) => {
    audit.complete = false
    audit.incompleteReasons = ['policy: AccessDenied (simulated)']
  })
  await openGovernance(page)
  await expect(page.getByTestId('audit-count')).toContainText('没有查全')
  await expect(page.getByTestId('audit-incomplete')).toContainText('AccessDenied (simulated)')
})

test('looking at another tab does not run the audit again', async ({ page }) => {
  let audits = 0
  page.on('request', (r) => {
    if (r.url().includes('/api/audit')) audits += 1
  })
  await openGovernance(page)
  await expect(page.getByTestId('audit-count')).toBeVisible()
  await openGovernance(page, 'config')
  await expect(policy(page)).toBeVisible()
  await openGovernance(page)
  await expect(page.getByTestId('audit-count')).toBeVisible()
  expect(audits).toBe(1)
})

test('switching buckets removes the old settings at once and shows a failure', async ({
  page,
  expectFailure,
}) => {
  expectFailure(/api\/governance/)
  await openGovernance(page, 'config')
  await expect(policy(page)).toHaveValue(/LegacyPartnerRead/)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(/api\/governance.*media-cdn-assets/, async (route) => {
    await gate
    await route.fulfill({ status: 500, json: { error: 'Simulated settings failure' } })
  })
  await bucket(page, 'media-cdn-assets').click()
  await expect(policy(page)).toHaveCount(0)
  release()
  await expect(page.getByText('加载存储桶配置失败')).toBeVisible()
  await expect(page.getByText('Simulated settings failure')).toBeVisible()
  await page.unroute(/api\/governance.*media-cdn-assets/)
  await page.getByRole('button', { name: '重试加载' }).click()
  await expect(policy(page)).toHaveValue('')
})

test('unsaved settings keep the version they started from after a refresh', async ({
  page,
  api,
  expectFailure,
}) => {
  expectFailure(/^409 POST .*\/api\/changes$/)
  await openGovernance(page, 'config')
  await policy(page).fill(DRAFT)
  // Another change makes the page read the settings again.
  const { versions } = await api.config(BUCKET)
  const reloaded = page.waitForResponse('**/api/governance?**')
  await api.change(BUCKET, {
    type: 'config',
    section: 'policy',
    value: null,
    baseVersion: versions.policy,
  })
  await (await reloaded).finished()
  await expect(policy(page)).toHaveValue(DRAFT)
  await savePolicy(page).click()
  await expect(page.getByText(/在你打开之后被改过/)).toBeVisible()
  expect((await api.config(BUCKET)).policy).toBeNull()
})

test('restores a deleted object', async ({ page, api }) => {
  expect(await api.read(BUCKET, 'finance/2026-Q4-tax-export.json')).toBeNull()
  await openGovernance(page, 'undelete')
  const line = page.getByRole('row').filter({ hasText: 'finance/2026-Q4-tax-export.json' })
  await line.getByRole('button', { name: '立即恢复' }).click()
  await expect(page.getByText('已完成: 恢复 1 个已删除对象')).toBeVisible()
  await expect(line).toHaveCount(0)
  expect(await api.read(BUCKET, 'finance/2026-Q4-tax-export.json')).not.toBeNull()
})

test('a failed scan and a failed restore of deleted objects are shown', async ({
  page,
  expectFailure,
}) => {
  expectFailure(/api\/deleted|^500 POST .*api\/changes$/)
  await fail(page, '**/api/deleted**', 'Simulated scan failure')
  await openGovernance(page, 'undelete')
  await expect(page.getByText('Simulated scan failure')).toBeVisible()
  await page.unroute('**/api/deleted**')
  await page.getByRole('button', { name: '重试扫描' }).click()
  await fail(page, '**/api/changes', 'Simulated restore failure')
  await page.getByRole('button', { name: '立即恢复' }).first().click()
  await expect(page.getByText('Simulated restore failure')).toBeVisible()
  await expect(page.getByRole('button', { name: '立即恢复' }).first()).toBeEnabled()
})

test('explains why a presigned URL fails', async ({ page }) => {
  await command(page, '临时链接')
  await page
    .getByTestId('link-check')
    .getByRole('textbox')
    .fill(
      'https://prod-datalake.s3.us-east-1.amazonaws.com/reports/demo.csv?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=ASIA1234567890EXAMPLE%2F20200101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef',
    )
  await page.getByRole('button', { name: '解析并诊断' }).click()
  await expect(page.getByText('链接已过期', { exact: true })).toBeVisible()
  await expect(page.getByText(/^\[URL_EXPIRED\]/)).toBeVisible()
  await expect(page.getByText(/^\[MISSING_STS_SECURITY_TOKEN\]/)).toBeVisible()
})

test('a blocked CORS request can be fixed from the probe', async ({ page }) => {
  await command(page, '跨域')
  await page.getByPlaceholder('https://your-frontend.com').fill('https://new.example.com')
  await page.getByRole('button', { name: '执行跨域探测' }).click()
  await page.getByRole('button', { name: '预览并应用建议 CORS 规则' }).click()
  await expect(changeDialog(page).getByTestId('change-diff')).toContainText('new.example.com')
  await page.getByTestId('change-confirm').click()
  await expect(changeDialog(page)).toHaveCount(0)
  await page.getByRole('button', { name: '执行跨域探测' }).click()
  await expect(page.getByRole('button', { name: '预览并应用建议 CORS 规则' })).toHaveCount(0)
  await expect(page.getByText(/规则模拟/)).toBeVisible()
})

test('no fix is offered for the CORS rules of another bucket', async ({ page }) => {
  await command(page, '跨域')
  await page.getByPlaceholder('https://your-frontend.com').fill('https://new.example.com')
  await page.route('**/api/cors-probe', (route) =>
    route.fulfill({
      json: { allowed: false, mode: 'live', diagnosis: 'No rule matches', suggestedRule: {} },
    }),
  )
  await page
    .getByPlaceholder(/实际对象 URL/)
    .fill('https://elsewhere.s3.us-east-1.amazonaws.com/a.txt')
  await page.getByRole('button', { name: '执行跨域探测' }).click()
  await expect(page.getByText(/这个地址不属于当前打开的桶/)).toBeVisible()
  await expect(page.getByRole('button', { name: '预览并应用建议 CORS 规则' })).toHaveCount(0)
})

test('the scan for deleted objects names its folder and can cover the bucket', async ({ page }) => {
  await browse(page, 'reports')
  await openGovernance(page, 'undelete')
  await expect(page.getByTestId('undelete-scope')).toContainText('prod-datalake/reports/')
  const gone = page.getByRole('row').filter({ hasText: 'finance/2026-Q4-tax-export.json' })
  await expect(gone).toHaveCount(0)
  await page.getByRole('button', { name: '扫描整个桶' }).click()
  await expect(gone).toBeVisible()
})

test('an old draft can be compared with the newest settings and saved', async ({ page, api }) => {
  await openGovernance(page, 'config')
  await policy(page).fill(DRAFT)
  await api.change(BUCKET, { type: 'fix', fix: 'remove_public_policy' })
  await page.getByRole('button', { name: /和最新的对比后保存/ }).click()
  await savePolicy(page).click()
  await page.getByTestId('change-confirm').click()
  await expect(page.getByText('已完成: 修改桶策略')).toBeVisible()
})

test('a setting the storage does not have is neither off nor editable', async ({ page }) => {
  await patchJson(page, '**/api/governance?**', (gov) => {
    gov.unsupportedSections = ['policy', 'encryption', 'versioning']
    gov.policy = null
    gov.encryption = null
    delete gov.versions.policy
    delete gov.versions.encryption
    // Can be read, but not written.
    delete gov.versions.cors
  })
  await openGovernance(page, 'config')
  await expect(page.getByText('此存储不提供这项设置')).toHaveCount(3)
  await expect(policy(page)).toHaveCount(0)
  await expect(savePolicy(page)).toHaveCount(0)
  await expect(cors(page)).not.toBeEditable()
  await expect(page.getByText('只能查看，不能在这里修改')).toHaveCount(1)
})

test('says that an audit without findings saw only the first objects', async ({ page }) => {
  await patchJson(page, '**/api/audit', (audit) => {
    audit.bucketsSampled = 1
    audit.complete = true
    for (const b of audit.buckets) b.findings = []
  })
  await openGovernance(page)
  await expect(page.getByTestId('audit-sampled')).toContainText('1 个桶没有看完')
})

test('the exported report opens, and its filter works', async ({ page, open }) => {
  await open()
  await openGovernance(page)
  const href = await page.locator('a[href*="/report.html"]').getAttribute('href')
  const report = await page.context().newPage()
  const errors: string[] = []
  report.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await report.goto(new URL(href!, page.url()).href)
  const shown = report.locator('article:visible, tbody tr:visible')
  const all = await shown.count()
  expect(all).toBeGreaterThan(0)
  await report.getByLabel('Filter by bucket or rule').fill('no bucket has this name')
  await expect(shown).toHaveCount(0)
  expect(errors).toEqual([])
})

test('an audit goes on while another page is open', async ({ page }) => {
  let asked = 0
  let answer = () => {}
  const held = new Promise<void>((resolve) => {
    answer = resolve
  })
  await page.route('**/api/audit', async (route) => {
    asked += 1
    await held
    await route.continue()
  })
  await openGovernance(page)
  await expect.poll(() => asked).toBe(1)
  await openGovernance(page, 'config')
  await expect(policy(page)).toBeVisible()
  await nav(page, '文件').click()
  await openGovernance(page)
  answer()
  await expect(page.getByTestId('audit-count')).toBeVisible()
  expect(asked).toBe(1)
})
