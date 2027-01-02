/** What was changed somewhere else since the person last looked, on top of the first page. */
import { type S3Server, startS3Server } from '../test/helpers/s3-server.js'
import { changeDialog, expect, nav, TOKEN, test } from './fixtures.js'

const WIPE = (id: string, days: number) =>
  `<LifecycleConfiguration><Rule><ID>${id}</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><Expiration><Days>${days}</Days></Expiration></Rule></LifecycleConfiguration>`

let s3: S3Server
test.beforeEach(async ({ api }) => {
  s3 = await startS3Server()
  for (const name of ['logs-a', 'logs-b', 'media']) s3.buckets.set(name, new Map())
  await api.post('/api/connections', {
    name: 'office',
    provider: 's3-compatible',
    region: 'us-east-1',
    endpoint: s3.endpoint,
    accessKeyId: 'key',
    secretAccessKey: 'secret',
    forcePathStyle: true,
  })
})
test.afterEach(() => s3.close())

test('says what was changed elsewhere, and puts it back or keeps it', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sagent.lang', 'zh'))
  await page.goto(`/?token=${TOKEN}`)
  await nav(page, '首页').click()
  const row = page.getByTestId('bucket-row')
  await expect(row).toHaveCount(3)
  await expect(page.getByTestId('no-news')).toBeVisible()
  await expect(page.getByTestId('news')).toHaveCount(0)
  await expect(row.first()).toContainText('未知')

  s3.settings.set('logs-a?lifecycle', WIPE('wipe', 1))
  s3.settings.set('logs-b?lifecycle', WIPE('wipe', 1))
  s3.settings.set('media?lifecycle', WIPE('keep', 400))
  s3.buckets.set('surprise', new Map())
  await page.getByRole('button', { name: '重新检查所有桶' }).click()

  const item = page.getByTestId('news-item')
  await expect(item).toHaveCount(3)
  await expect(page.getByTestId('no-news')).toHaveCount(0)
  // Two buckets with the same change are one line.
  const logs = item.filter({ hasText: 'logs-a' })
  await expect(logs).toContainText('logs-b')
  await expect(logs).toContainText('整个桶')
  await expect(logs).toContainText('在别处改的')
  await expect(item.filter({ hasText: 'surprise' })).toContainText('这是新出现的桶')

  await item.filter({ hasText: 'surprise' }).getByTestId('news-accept').click()
  await expect(item).toHaveCount(2)

  await logs.getByTestId('news-back').click()
  await expect(changeDialog(page)).toContainText('改回上次看到的样子')
  await changeDialog(page).getByTestId('change-confirm').click()
  await expect(item).toHaveCount(1)
  expect(s3.settings.has('logs-a?lifecycle')).toBe(false)
  expect(s3.settings.has('logs-b?lifecycle')).toBe(false)

  await page.keyboard.press('Escape')
  await item.getByRole('button', { name: '定成目标' }).click()
  const form = page.getByTestId('goal-dialog')
  await expect(form.getByLabel('桶', { exact: true })).toHaveValue('media')
  await page.keyboard.press('Escape')

  await item.getByTestId('news-accept').click()
  await expect(page.getByTestId('news')).toHaveCount(0)
  await page.reload()
  await nav(page, '首页').click()
  await expect(page.getByTestId('no-news')).toBeVisible()
  expect(s3.settings.has('media?lifecycle')).toBe(true)
})
