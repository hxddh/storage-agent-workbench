import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type APIRequestContext, test as base, expect, type Page } from '@playwright/test'

export { expect }

const TOKEN = 'sagent_e2e_token'
export const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url))

export interface Server {
  url: string
  home: string
  /** The whole environment of the server: nothing of the caller's, so no real credentials. */
  env: Record<string, string>
}

export interface Change {
  id: string
  status: string
  op: { kind: string }
  diff: string
  risks: Array<{ code: string; message: string }>
  receipt?: { shareUrl?: string }
}

export interface Step {
  conn: string
  bucket: string
  intent: Record<string, unknown>
  solves?: string[]
}

async function start(env: Record<string, string>, cwd: string) {
  const child: ChildProcess = spawn(process.execPath, [ENTRY, '--port', '0', '--no-open'], {
    env,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const url = await new Promise<string>((resolve, reject) => {
    let out = ''
    const read = (chunk: Buffer) => {
      out += chunk
      const found = /listening on (http:\/\/\S+)/.exec(out)
      if (found) resolve(found[1]!)
    }
    child.stdout!.on('data', read)
    child.stderr!.on('data', read)
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`The server exited (${code}):\n${out}`)))
  })
  return { child, url }
}

/** Direct access to the API, as another window or program would have. */
export class Api {
  constructor(private readonly http: APIRequestContext) {}

  async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const res = await this.http.get(path, { params: { conn: 'sandbox', ...params } })
    expect(res.ok(), `GET ${path}: ${res.status()}`).toBe(true)
    return res.json()
  }

  async post<T>(path: string, data: unknown): Promise<T> {
    const res = await this.http.post(path, { data })
    expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true)
    return res.json()
  }

  changes = async () => (await this.get<{ changes: Change[] }>('/api/changes')).changes

  propose = (bucket: string, intent: Record<string, unknown>) =>
    this.post<Change>('/api/changes', { conn: 'sandbox', bucket, intent })

  plan = (goal: string, steps: Array<Omit<Step, 'conn'>>, reason?: string) =>
    this.post<Change>('/api/changes', {
      goal,
      reason,
      steps: steps.map((s) => ({ conn: 'sandbox', ...s })),
    })

  async change(bucket: string, intent: Record<string, unknown>): Promise<Change> {
    const { id } = await this.propose(bucket, intent)
    const done = await this.post<Change>(`/api/changes/${id}/apply`, { confirm: true })
    expect(done.status).toBe('applied')
    return done
  }

  async put(bucket: string, key: string, content: string): Promise<void> {
    const { id } = await this.propose(bucket, { type: 'put', key })
    const res = await this.http.put(`/api/changes/${id}/content?confirm=1`, {
      data: Buffer.from(content),
      headers: { 'content-type': 'application/octet-stream' },
    })
    expect((await res.json()).status).toBe('applied')
  }

  /** The content of an object, or null when it does not exist. */
  async read(bucket: string, key: string): Promise<string | null> {
    const res = await this.http.get('/api/objects/download', {
      params: { conn: 'sandbox', bucket, key },
    })
    if (res.status() === 404) return null
    expect(res.ok()).toBe(true)
    return res.text()
  }

  config = (bucket: string) =>
    this.get<{
      policy: { Statement: Array<{ Sid?: string }> } | null
      publicAccessBlock: Record<string, boolean>
      lifecycleRules: unknown[]
      versions: Record<string, string>
    }>('/api/governance', { bucket })
}

interface Fixtures {
  server: Server
  api: Api
  /** Responses with an error status that this test expects, by URL. All others fail the test. */
  expectFailure: (url: RegExp) => void
  /** Opens the workbench with the demo bucket loaded. */
  open: (opts?: { lang?: 'zh' | 'en' }) => Promise<void>
}

export const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright needs the destructured argument.
  server: async ({}, use) => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-e2e-'))
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      SAGENT_HOME: join(home, 'state'),
      SAGENT_TOKEN: TOKEN,
      SAGENT_NO_UPDATE_CHECK: '1',
    }
    const { child, url } = await start(env, home)
    await use({ url, home, env })
    const gone = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGTERM')
    await gone
    rmSync(home, { recursive: true, force: true })
  },

  baseURL: async ({ server }, use) => use(server.url),

  api: async ({ playwright, server }, use) => {
    const http = await playwright.request.newContext({
      baseURL: server.url,
      extraHTTPHeaders: { authorization: `Bearer ${TOKEN}` },
    })
    await use(new Api(http))
    await http.dispose()
  },

  expectFailure: [
    async ({ page }, use) => {
      const allowed: RegExp[] = []
      const failures: string[] = []
      const errors: string[] = []
      page.on('pageerror', (err) => errors.push(err.message))
      page.on('console', (msg) => {
        // Failed requests are reported by the browser too; they are checked below.
        if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) {
          errors.push(msg.text())
        }
      })
      page.on('response', (res) => {
        if (res.status() >= 400) {
          failures.push(`${res.status()} ${res.request().method()} ${res.url()}`)
        }
      })
      await use((url) => allowed.push(url))
      expect(errors, 'errors in the page').toEqual([])
      expect(
        failures.filter((f) => !allowed.some((a) => a.test(f))),
        'failed requests',
      ).toEqual([])
    },
    { auto: true },
  ],

  open: async ({ page }, use) => {
    await use(async ({ lang = 'zh' } = {}) => {
      await page.addInitScript((l) => {
        if (!localStorage.getItem('sagent.lang')) localStorage.setItem('sagent.lang', l)
      }, lang)
      await page.goto(`/?token=${TOKEN}`)
      const files = page.locator('nav').getByRole('button', { name: /^(文件|Files)/ })
      await expect(page.locator('main header:visible')).toBeVisible()
      // On a phone the list of views is folded away.
      if (!(await files.isVisible()))
        await page.locator('main header:visible button').first().click()
      await files.click()
      await expect(row(page, 'events')).toBeVisible()
    })
  },
})

/** A line of the file list. */
export const row = (page: Page, name: string) =>
  page.locator('main div.group.grid').filter({ has: page.getByText(name, { exact: true }) })

export const inspector = (page: Page) => page.locator('[data-inspector-panel="true"]')
export const changeDialog = (page: Page) => page.getByTestId('change-dialog')
export const discardDialog = (page: Page) => page.getByTestId('discard-dialog')
export const bucket = (page: Page, name: string) =>
  page.locator('aside').getByRole('button', { name, exact: true })

/** Opens one folder after the other from the current one, then an object. */
export async function browse(page: Page, ...names: string[]) {
  for (const name of names) await row(page, name).click()
}

export async function openGovernance(page: Page, tab: 'audit' | 'config' | 'tools' = 'audit') {
  await page.locator('nav').getByRole('button', { name: '治理' }).click()
  const name = { audit: '安全与成本体检', config: '桶配置', tools: '诊断工具' }[tab]
  await page.locator('main header:visible').getByRole('button', { name }).click()
}

/** Replaces the JSON answer of a GET route, starting from the real one. */
export async function patchJson(
  page: Page,
  url: string | RegExp,
  patch: (body: Record<string, any>) => void,
) {
  await page.route(url, async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    patch(json)
    await route.fulfill({ response, json })
  })
}

export const fail = (page: Page, url: string | RegExp, error: string) =>
  page.route(url, (route) => route.fulfill({ status: 500, json: { error } }))

/** Whether the keyboard focus is inside the element with this selector. */
export const focusInside = (page: Page, selector: string) =>
  page.evaluate((s) => Boolean(document.activeElement?.closest(s)), selector)
