/** The page inside the desktop app. The shell is replaced by a record of what the page tells it. */
import type { Page } from '@playwright/test'
import { browse, expect, inspector, row, search, test } from './fixtures.js'

const inShell = (page: Page) =>
  page.addInitScript(() => {
    const told: Array<[string, unknown]> = []
    Object.assign(window, {
      told,
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: unknown) => {
          told.push([cmd, args])
          return cmd === 'zoom_page' ? 1.25 : null
        },
      },
    })
  })
const told = (page: Page, cmd: string) =>
  page.evaluate(
    (name) =>
      (window as unknown as { told: Array<[string, unknown]> }).told
        .filter(([c]) => c === name)
        .map(([, args]) => args),
    cmd,
  )
const fromShell = (page: Page, name: string, detail: unknown = null) =>
  page.evaluate(([n, d]) => window.dispatchEvent(new CustomEvent(n as string, { detail: d })), [
    name,
    detail,
  ] as const)

test('asks before quitting, and quits only when told to', async ({ page, open }) => {
  await inShell(page)
  await open()
  const dialog = page.getByTestId('quit-dialog')
  await fromShell(page, 'sagent:quit')
  await expect(dialog).toBeVisible()
  expect(await told(page, 'quit_asked')).toHaveLength(1)
  // Enter takes the safe answer.
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  expect(await told(page, 'quit_now')).toHaveLength(0)

  await fromShell(page, 'sagent:quit')
  await dialog.getByRole('button', { name: '仍然退出' }).click()
  expect(await told(page, 'quit_now')).toHaveLength(1)
})

test('looks and answers like a window of the system', async ({ page, open }) => {
  await inShell(page)
  await open()
  const html = page.locator('html')
  expect((await told(page, 'set_language'))[0]).toEqual({ lang: 'zh' })
  await expect(html).toHaveClass(/\bdesktop\b/)
  await expect(html).toHaveAttribute('style', /--desktop-zoom: 1\.25/)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(html).toHaveClass(/window-inactive/)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(html).not.toHaveClass(/window-inactive/)

  await expect(row(page, 'logs')).toBeVisible()
  const filter = search(page)
  /** Whether the menu of the browser would open. */
  const opens = (selector: 'main' | 'input') =>
    page.evaluate((s) => {
      const at = document.querySelector(s === 'main' ? 'main' : '[data-file-search]')!
      return at.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    }, selector)
  expect(await opens('main')).toBe(false)
  expect(await opens('input')).toBe(true)

  await filter.fill('abc')
  await fromShell(page, 'sagent:menu', 'select-all')
  await page.keyboard.type('x')
  await expect(filter).toHaveValue('x')
})

test('the menu of the app acts on what is chosen', async ({ page, open }) => {
  await inShell(page)
  await open()
  const offered = async () =>
    ((await told(page, 'set_menu_state')).at(-1) as { menu: { enabled: string[] } }).menu.enabled
  expect(await offered()).not.toContain('delete')
  await row(page, 'logs').click()
  await expect.poll(offered).toEqual(expect.arrayContaining(['delete', 'download', 'upload']))
  await fromShell(page, 'sagent:menu', 'delete')
  await expect(page.getByTestId('change-dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  // While the deletion is still being prepared the item is grey, and nobody can choose it.
  await expect.poll(offered).toContain('new-folder')
  await fromShell(page, 'sagent:menu', 'new-folder')
  await expect(page.getByLabel('新目录名')).toBeFocused()
  // In a text field the same keys edit the text.
  await expect.poll(offered).not.toContain('delete')
})

test('quitting asks about edits that are not saved, and the menu works beside a text', async ({
  page,
  api,
  open,
}) => {
  await api.put('prod-datalake', 'work/a.txt', 'aaa')
  await inShell(page)
  await open()
  await browse(page, 'work', 'a.txt')
  await inspector(page).getByRole('button', { name: '编辑' }).first().click()
  await inspector(page).getByRole('textbox').first().fill('my draft')
  await expect
    .poll(async () => (await told(page, 'set_progress')).at(-1))
    .toEqual({ fraction: null, held: true })
  await fromShell(page, 'sagent:quit')
  await expect(page.getByTestId('quit-dialog')).toContainText('没保存的编辑会丢失')
  await page.keyboard.press('Escape')
  await search(page).focus()
  await fromShell(page, 'sagent:menu', 'tab:governance')
  await expect(page.getByRole('tab', { name: '体检' })).toBeVisible()
})
