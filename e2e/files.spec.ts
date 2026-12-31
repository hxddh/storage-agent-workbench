import {
  browse,
  bucket,
  changeDialog,
  expect,
  fail,
  inspector,
  patchJson,
  row,
  test,
} from './fixtures'

const file = (name: string, content: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(content),
})
const search = 'main header:visible input[placeholder]'

test.beforeEach(({ open }) => open())

test('searches the whole bucket and returns to the folder view', async ({ page }) => {
  await page.locator(search).click()
  await page.getByRole('button', { name: '全桶' }).click()
  await page.locator(search).fill('.parquet')
  await page.locator(search).press('Enter')
  await expect(page.locator('main header:visible').getByText(/命中/)).toBeVisible()
  await expect(page.getByText('events/dt=2026-12-25/part-00000.parquet').first()).toBeVisible()
  await page.locator(search).fill('')
  await page.getByRole('button', { name: '全桶' }).click()
  await expect(row(page, 'events')).toBeVisible()
})

test('a search is dropped when the text changes, and its late answer too', async ({ page }) => {
  await page.locator(search).click()
  await page.getByRole('button', { name: '全桶' }).click()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/objects/search**', async (route) => {
    await gate
    await route.continue()
  })
  const late = page.waitForResponse('**/api/objects/search**')
  await page.locator(search).fill('.parquet')
  await page.locator(search).press('Enter')
  await page.locator(search).fill('.parquetx')
  release()
  await (await late).finished()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  await expect(page.locator('main header:visible').getByText(/命中/)).toHaveCount(0)
  await expect(page.locator('main header:visible').getByText('按回车搜索')).toBeVisible()
})

test('a search that stopped says how far it got', async ({ page }) => {
  await patchJson(page, '**/api/objects/search**', (res) => {
    res.truncated = true
    res.coverage =
      'Only part was searched: 20,000 objects in the bucket, up to the key "m/9". Later keys were not looked at. Search inside a folder to go further.'
  })
  await page.locator(search).click()
  await page.getByRole('button', { name: '全桶' }).click()
  await page.locator(search).fill('.parquet')
  await page.locator(search).press('Enter')
  await expect(page.getByTestId('search-coverage')).toContainText('到 "m/9" 为止')
})

test('creates a folder at once, without a question', async ({ page, api }) => {
  await page.getByTitle('新建目录').click()
  await page.getByPlaceholder('输入新目录名...').fill('e2e-folder')
  await page.getByPlaceholder('输入新目录名...').press('Enter')
  await expect(row(page, 'e2e-folder')).toBeVisible()
  await expect(changeDialog(page)).toHaveCount(0)
  expect((await api.changes())[0]).toMatchObject({ status: 'applied', op: { kind: 'folder' } })
})

test('delete asks first, and Cancel deletes nothing', async ({ page, api }) => {
  await browse(page, 'reports')
  await row(page, 'storage-cost-summary.csv').getByRole('checkbox').check()
  await page.getByRole('button', { name: '删除', exact: true }).click()
  await expect(changeDialog(page).getByTestId('risk-data_loss')).toBeVisible()
  await expect(changeDialog(page).getByTestId('change-diff')).toContainText(
    '- reports/storage-cost-summary.csv',
  )
  await changeDialog(page).getByRole('button', { name: '取消' }).click()
  await expect(changeDialog(page)).toHaveCount(0)
  await expect(row(page, 'storage-cost-summary.csv')).toBeVisible()
  expect(await api.read('prod-datalake', 'reports/storage-cost-summary.csv')).toContain('prefix,')
  await expect.poll(async () => (await api.changes())[0]?.status).toBe('rejected')
})

test('delete from the row menu asks too, and Apply deletes', async ({ page, api }) => {
  await browse(page, 'reports')
  await row(page, 'storage-cost-summary.csv').click({ button: 'right' })
  await page.getByRole('menu').getByRole('menuitem', { name: '删除' }).click()
  await page.getByTestId('change-confirm').click()
  await expect(changeDialog(page)).toHaveCount(0)
  await expect(row(page, 'storage-cost-summary.csv')).toHaveCount(0)
  expect(await api.read('prod-datalake', 'reports/storage-cost-summary.csv')).toBeNull()
})

test('a filter takes hidden rows out of the selection, so delete leaves them alone', async ({
  page,
  api,
}) => {
  await browse(page, 'raw-iot-tiny', 'device-00')
  for (const name of ['msg-0000.json', 'msg-0006.json', 'msg-0012.json']) {
    await row(page, name).getByRole('checkbox').check()
  }
  await expect(page.getByText('3 已选')).toBeVisible()
  await page.locator(search).fill('0006')
  await expect(page.getByText('1 已选')).toBeVisible()
  await page.getByRole('button', { name: '删除', exact: true }).click()
  await expect(changeDialog(page).getByTestId('change-diff')).toHaveText(
    '- raw-iot-tiny/device-00/msg-0006.json',
  )
  await page.getByTestId('change-confirm').click()
  await expect(row(page, 'msg-0006.json')).toHaveCount(0)
  await page.locator(search).fill('')
  await expect(row(page, 'msg-0000.json')).toBeVisible()
  await expect(row(page, 'msg-0012.json')).toBeVisible()
  expect(await api.read('prod-datalake', 'raw-iot-tiny/device-00/msg-0006.json')).toBeNull()
})

test('storage class is shown before it runs, then reports the receipt', async ({ page, api }) => {
  await browse(page, 'reports')
  await row(page, 'storage-cost-summary.csv').getByRole('checkbox').check()
  await page.getByRole('button', { name: '存储类型', exact: true }).last().click()
  await expect(changeDialog(page)).toContainText('将 1 个对象改为 STANDARD_IA')
  await page.getByTestId('change-confirm').click()
  await expect(page.getByText(/已完成.*STANDARD_IA/)).toBeVisible()
  await expect(row(page, 'storage-cost-summary.csv')).toContainText('STANDARD_IA')
  await expect.poll(async () => (await api.changes())[0]?.status).toBe('applied')
})

test('a new upload needs no question', async ({ page, api }) => {
  await page.locator('input[type="file"]').setInputFiles(file('hello.txt', 'hello'))
  await expect(page.getByText('已上传 hello.txt')).toBeVisible()
  await expect(row(page, 'hello.txt')).toBeVisible()
  expect(await api.read('prod-datalake', 'hello.txt')).toBe('hello')
})

test('says which files of an upload failed', async ({ page, api, expectFailure }) => {
  expectFailure(/content/)
  let n = 0
  await page.route('**/api/changes/*/content**', (route) =>
    n++ === 0 ? route.abort() : route.continue(),
  )
  await page.locator('input[type="file"]').setInputFiles([file('u1.txt', '1'), file('u2.txt', '2')])
  await expect(page.getByText(/已上传 1 个，1 个没有上传：u[12]\.txt/)).toBeVisible()
  const stored = await Promise.all(['u1', 'u2'].map((u) => api.read('prod-datalake', `${u}.txt`)))
  expect(stored.filter((v) => v !== null)).toHaveLength(1)
})

test('dropped files upload even when the browser gives no file entries', async ({ page, api }) => {
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' }))
    Object.defineProperty(dt.items[0], 'webkitGetAsEntry', { value: () => null })
    document
      .querySelector('main > div:not([hidden]) > div')!
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(page.getByText('已上传 dropped.txt')).toBeVisible()
  expect(await api.read('prod-datalake', 'dropped.txt')).toBe('dropped')
})

test('says which dropped entries could not be read', async ({ page, api }) => {
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'locked.txt'))
    const entry = {
      isFile: true,
      name: 'locked.txt',
      fullPath: '/locked.txt',
      file: (_ok: unknown, no: (e: Error) => void) => no(new Error('locked')),
    }
    Object.defineProperty(DataTransferItem.prototype, 'webkitGetAsEntry', { value: () => entry })
    document
      .querySelector('main > div:not([hidden]) > div')!
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(page.getByText('1 项无法读取，没有上传：locked.txt')).toBeVisible()
  expect(await api.read('prod-datalake', 'locked.txt')).toBeNull()
})

test.describe('uploading over existing objects', () => {
  const files = [file('a.txt', 'new a'), file('b.txt', 'new b'), file('c.txt', 'new c')]

  test.beforeEach(async ({ page, api }) => {
    await api.put('media-cdn-assets', 'a.txt', 'old a')
    await api.put('media-cdn-assets', 'b.txt', 'old b')
    await bucket(page, 'media-cdn-assets').click()
    await expect(row(page, 'a.txt')).toBeVisible()
    await page.locator('input[type="file"]').setInputFiles(files)
    await expect(changeDialog(page)).toContainText('覆盖 2 个现有对象')
  })

  test('asks once and lists only the files that are replaced', async ({ page, api }) => {
    await expect(changeDialog(page).getByRole('listitem')).toHaveText(['a.txt', 'b.txt'])
    await page.getByTestId('change-confirm').click()
    await expect(page.getByText('已上传 3 个对象')).toBeVisible()
    await expect(changeDialog(page)).toHaveCount(0)
    for (const name of ['a', 'b', 'c']) {
      expect(await api.read('media-cdn-assets', `${name}.txt`)).toBe(`new ${name}`)
    }
  })

  test('Cancel uploads nothing at all', async ({ page, api }) => {
    await changeDialog(page).getByRole('button', { name: '取消' }).click()
    await expect(changeDialog(page)).toHaveCount(0)
    await expect
      .poll(async () => (await api.changes()).filter((c) => c.status === 'rejected').length)
      .toBe(3)
    expect(await api.read('media-cdn-assets', 'a.txt')).toBe('old a')
    expect(await api.read('media-cdn-assets', 'c.txt')).toBeNull()
  })
})

test('a slow answer for one object never replaces the object opened after it', async ({ page }) => {
  await browse(page, 'raw-iot-tiny', 'device-00')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(/api\/objects\/(preview|stat).*msg-0006/, async (route) => {
    await gate
    await route.continue()
  })
  const late = page.waitForResponse(/preview.*msg-0006/)
  await row(page, 'msg-0006.json').click()
  await row(page, 'msg-0012.json').click()
  await expect(inspector(page).getByText(/"seq":\s*12\b/)).toBeVisible()
  release()
  await (await late).finished()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  await expect(inspector(page)).toContainText('raw-iot-tiny/device-00/msg-0012.json')
  await expect(inspector(page).getByText(/"seq":\s*6\b/)).toHaveCount(0)
})

test('a failed preview shows the error and Retry loads it', async ({ page, expectFailure }) => {
  expectFailure(/objects\/preview/)
  await browse(page, 'reports')
  await fail(page, '**/api/objects/preview**', 'Simulated preview failure')
  await row(page, 'storage-cost-summary.csv').click()
  await expect(inspector(page).getByText('Simulated preview failure')).toBeVisible()
  await page.unroute('**/api/objects/preview**')
  await inspector(page).getByRole('button', { name: '重试加载' }).click()
  await expect(inspector(page).getByText(/^CSV/)).toBeVisible()
})

test('a failed preview keeps the facts and the tags', async ({ page, expectFailure }) => {
  expectFailure(/objects\/preview/)
  await browse(page, 'reports')
  await fail(page, '**/api/objects/preview**', 'Simulated preview failure')
  await row(page, 'storage-cost-summary.csv').click()
  await expect(inspector(page).getByText('Simulated preview failure')).toBeVisible()
  await inspector(page).getByRole('button', { name: '元数据', exact: true }).click()
  await expect(inspector(page).getByText('text/csv')).toBeVisible()
  await expect(inspector(page).getByText('Simulated preview failure')).toHaveCount(0)
})

test('the open object shows its tags as they are after an undo', async ({ page, api }) => {
  const done = await api.change('prod-datalake', {
    type: 'tags',
    key: 'reports/storage-cost-summary.csv',
    tags: { e2e: 'new' },
  })
  await browse(page, 'reports', 'storage-cost-summary.csv')
  await inspector(page).getByRole('button', { name: '元数据', exact: true }).click()
  await expect(inspector(page).getByText('e2e=new')).toBeVisible()
  const undo = await api.post<{ id: string }>(`/api/changes/${done.id}/undo`, {})
  await api.post(`/api/changes/${undo.id}/apply`, { confirm: true })
  await expect(inspector(page).getByText('e2e=new')).toHaveCount(0)
})

test('running SQL again clears the old result first', async ({ page }) => {
  await browse(page, 'events', 'dt=2026-12-25', 'part-00000.parquet')
  await inspector(page).getByRole('button', { name: 'SQL 查询' }).click()
  const summary = inspector(page).getByText(/扫描 120 行/)
  await expect(summary).toBeVisible()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/objects/query', async (route) => {
    await gate
    await route.continue()
  })
  await inspector(page).getByRole('button', { name: '运行 SQL' }).click()
  await expect(summary).toHaveCount(0)
  await expect(inspector(page).getByRole('table')).toHaveCount(0)
  release()
  await expect(summary).toBeVisible()
})

test('switching buckets clears the filter, the selection and the open object', async ({ page }) => {
  await browse(page, 'reports', 'storage-cost-summary.csv')
  await expect(inspector(page)).toBeVisible()
  await row(page, 'storage-cost-summary.csv').getByRole('checkbox').check()
  await page.locator(search).fill('storage')
  await bucket(page, 'media-cdn-assets').click()
  await expect(row(page, 'brand')).toBeVisible()
  await expect(page.locator(search)).toHaveValue('')
  await expect(inspector(page)).toHaveCount(0)
  await expect(page.getByText(/已选/)).toHaveCount(0)
})
