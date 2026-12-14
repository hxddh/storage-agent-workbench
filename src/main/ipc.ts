import { copyFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, sep } from 'node:path'
import type {
  AccountInput,
  AppSettings,
  ContextRef,
  ModelInput,
  TaskModel,
  ThinkingLevel,
} from '@shared/contract'
import { BrowserWindow, dialog, app as electronApp, ipcMain, nativeTheme, shell } from 'electron'
import type { App } from './app'
import { detectLocalModels } from './local-models'
import { contextFor, listModels, thinkingFor } from './model-catalog'
import { awsProfiles } from './providers'

const PROVIDERS = new Set(['openai', 'anthropic', 'compatible'])
const THINKING = new Set<ThinkingLevel>(['off', 'low', 'medium', 'high'])
const MAX_ATTACHMENT = 4 * 1024 * 1024 * 1024

/** A file the user may attach: never the app's own database, key or settings. */
function safeAttachment(path: string): boolean {
  const data = electronApp.getPath('userData')
  return path !== data && !path.startsWith(`${data}${sep}`)
}

export function registerIpc(app: App): void {
  ipcMain.handle('agent:bootstrap', () => app.bootstrap())

  ipcMain.handle('agent:openTask', (_event, id: string, focus?: string) =>
    app.tasks.open(id, focus),
  )

  ipcMain.handle('agent:older', (_event, id: string, before: string) => app.tasks.older(id, before))

  ipcMain.handle('agent:childEntries', (_event, id: string) => app.tasks.childEntries(id))

  ipcMain.handle(
    'agent:createTask',
    async (_event, text: string, tokens: string[], context?: ContextRef[]) => {
      const id = await app.tasks.newTask(text)
      const files = await app.staging.consume(tokens, id, app.uploadsFor(id))
      await app.engine.submit(id, text, files, context)
      return app.tasks.open(id)
    },
  )

  ipcMain.handle(
    'agent:send',
    async (_event, taskId: string, text: string, tokens: string[], context?: ContextRef[]) => {
      const files = await app.staging.consume(tokens, taskId, app.uploadsFor(taskId))
      await app.engine.submit(taskId, text, files, context)
    },
  )

  ipcMain.handle('agent:storageRefs', (_event, query: string) =>
    app.tasks.storageRefs(String(query ?? '').slice(0, 120)),
  )
  ipcMain.handle('agent:setTaskModel', (_event, taskId: string, model: TaskModel | null) =>
    app.tasks.setTaskModel(taskId, model),
  )

  ipcMain.handle(
    'agent:steer',
    async (_event, taskId: string, text: string, tokens: string[] = [], context?: ContextRef[]) => {
      const files = await app.staging.consume(tokens, taskId, app.uploadsFor(taskId))
      await app.engine.steer(taskId, text, files, context)
    },
  )
  ipcMain.handle('agent:stop', (_event, taskId: string) => app.engine.stop(taskId))
  ipcMain.handle('agent:renameTask', (_event, id: string, title: string) =>
    app.tasks.rename(id, title),
  )
  ipcMain.handle('agent:pinTask', (_event, id: string, pinned: boolean) =>
    app.tasks.pin(String(id), Boolean(pinned)),
  )
  ipcMain.handle('agent:deleteTask', (_event, id: string) => app.tasks.deleteTask(id))
  ipcMain.handle('agent:retryTask', (_event, id: string) => app.engine.retry(id))
  ipcMain.handle('agent:continueTask', (_event, id: string) => app.engine.continueTask(id))
  ipcMain.handle('agent:search', (_event, query: string) => app.tasks.search(query))

  ipcMain.handle(
    'agent:saveText',
    async (_event, input: { name: string; content: string; kind: 'markdown' | 'csv' | 'json' }) => {
      if (typeof input?.content !== 'string' || input.content.length > 10 * 1024 * 1024)
        return false
      const extension = input.kind === 'csv' ? 'csv' : input.kind === 'json' ? 'json' : 'md'
      const result = await dialog.showSaveDialog({
        title: 'Save',
        defaultPath: input.name.endsWith(`.${extension}`)
          ? input.name
          : `${input.name}.${extension}`,
        filters: [
          input.kind === 'csv'
            ? { name: 'CSV', extensions: ['csv'] }
            : input.kind === 'json'
              ? { name: 'JSON', extensions: ['json'] }
              : { name: 'Markdown', extensions: ['md'] },
        ],
      })
      if (result.canceled || !result.filePath) return false
      await writeFile(result.filePath, input.content, 'utf8')
      return true
    },
  )

  ipcMain.handle('agent:exportPdf', async () => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    if (!window) return false
    const result = await dialog.showSaveDialog(window, {
      title: 'Save PDF',
      defaultPath: 'storage-agent-conversation.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    })
    if (result.canceled || !result.filePath) return false
    const pdf = await window.webContents.printToPDF({ printBackground: true })
    await writeFile(result.filePath, pdf)
    return true
  })

  ipcMain.handle('agent:pickFiles', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Attach a log or inventory',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Logs and inventories',
          extensions: ['log', 'txt', 'csv', 'tsv', 'jsonl', 'json', 'parquet', 'gz'],
        },
        { name: 'All files', extensions: ['*'] },
      ],
    })
    if (result.canceled) return []
    return app.staging.stage(result.filePaths.filter(safeAttachment))
  })

  // Paths come from files the user dropped or pasted; the preload resolves them
  // with webUtils, which yields nothing for a file the page made up.
  ipcMain.handle('agent:stagePaths', async (_event, paths: unknown) => {
    if (!Array.isArray(paths)) return []
    const accepted: string[] = []
    for (const path of paths.slice(0, 10)) {
      if (typeof path !== 'string' || !isAbsolute(path) || !safeAttachment(path)) continue
      const info = await stat(path).catch(() => null)
      if (info?.isFile() && info.size <= MAX_ATTACHMENT) accepted.push(path)
    }
    return app.staging.stage(accepted)
  })

  ipcMain.handle('agent:awsProfiles', () => awsProfiles())

  ipcMain.handle('agent:localModels', () => detectLocalModels())

  ipcMain.handle('agent:installUpdate', () => app.installUpdate?.())

  ipcMain.handle('agent:saveAccount', async (_event, input: AccountInput) => {
    const account = await app.providers.save(input)
    await app.runtime.refreshDigest()
    return account
  })

  ipcMain.handle('agent:deleteAccount', async (_event, id: string) => {
    await app.providers.remove(id)
    await app.runtime.refreshDigest()
  })

  ipcMain.handle('agent:testAccount', (_event, id: string) => app.providers.test(id))

  ipcMain.handle('agent:saveModel', async (_event, input: ModelInput) => {
    if (!PROVIDERS.has(input.provider)) throw new Error('Unknown model provider.')
    const modelId = input.modelId?.trim()
    if (!modelId) throw new Error('A model id is required.')
    const key = input.apiKey?.trim()
    // Without a new key, only a key saved for this provider at this endpoint is reused.
    const savedRef = app.settings.keyFor(input.provider, input.baseUrl)
    if (!key && !savedRef) throw new Error('Enter an API key for this model provider and endpoint.')
    const keyRef = key ? app.vault.seal(key) : savedRef
    if (!keyRef) throw new Error('An API key is required.')
    app.settings.setModel({
      provider: input.provider,
      modelId,
      baseUrl: input.baseUrl?.trim() ?? '',
      contextWindow:
        input.contextWindow && input.contextWindow > 0
          ? Math.min(Math.round(input.contextWindow), 10_000_000)
          : contextFor(modelId),
      thinking:
        input.thinking && THINKING.has(input.thinking)
          ? input.thinking
          : thinkingFor(modelId, input.provider),
      keyRef,
    })
    // Every run installs its model when it starts; nothing global to replace here.
  })

  ipcMain.handle('agent:clearModel', async () => {
    app.settings.setModel(null)
  })

  ipcMain.handle('agent:testModel', (_event, input?: ModelInput) => {
    if (input && !PROVIDERS.has(input.provider)) throw new Error('Unknown model provider.')
    return app.testModel(input)
  })

  ipcMain.handle(
    'agent:listModels',
    (
      _event,
      input: { provider: 'openai' | 'anthropic' | 'compatible'; baseUrl: string; apiKey?: string },
    ) => {
      if (!PROVIDERS.has(input?.provider)) throw new Error('Unknown model provider.')
      // A saved key goes only to the provider and endpoint it was saved for.
      const saved = app.settings.keyFor(input.provider, input.baseUrl)
      const key = input.apiKey?.trim() || (saved ? app.vault.open(saved) : '')
      return listModels({
        provider: input.provider,
        baseUrl: String(input.baseUrl ?? ''),
        apiKey: key,
      })
    },
  )

  ipcMain.handle('agent:saveSettings', async (_event, patch: Partial<AppSettings>) => {
    app.settings.patch(patch)
    if (patch.theme) nativeTheme.themeSource = patch.theme
    // Started at login, the app opens no window: schedules run in the background.
    if (typeof patch.openAtLogin === 'boolean')
      electronApp.setLoginItemSettings({ openAtLogin: patch.openAtLogin, args: ['--background'] })
  })

  ipcMain.handle('agent:mcpServers', () => app.runtime.mcp?.status() ?? [])

  ipcMain.handle('agent:datasets', () => app.tasks.datasetRows())

  ipcMain.handle('agent:deleteDataset', (_event, id: string) => app.tasks.deleteDataset(id))

  ipcMain.handle('agent:workspace', () => app.tasks.workspaceEntries())

  ipcMain.handle('agent:deleteWorkspacePath', (_event, path: string) =>
    app.tasks.deleteWorkspacePath(String(path)),
  )

  ipcMain.handle('agent:openWorkspace', async (_event, path?: string) => {
    const root = app.tasks.workspaceFolder()
    // A path the window names is resolved inside the workspace, never outside it.
    const target = path ? app.runtime.tools.workspace?.resolve(String(path)) : root
    await shell.openPath(target ?? root)
  })

  ipcMain.handle('agent:saveExport', async (_event, path: string) => {
    const source = app.runtime.tools.workspace?.resolve(String(path))
    if (!source) return false
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: source.split(/[\\/]/).pop(),
    })
    if (canceled || !filePath) return false
    await copyFile(source, filePath)
    return true
  })

  ipcMain.handle('agent:skills', () => app.tasks.skills())

  ipcMain.handle('agent:board', () => app.tasks.board())

  // A change runs only from here: the user's click in the window, never the conversation.
  ipcMain.handle('agent:change', (_event, id: string) => app.approvals.get(String(id)))

  ipcMain.handle('agent:approveChange', (_event, id: string) => app.approvals.approve(String(id)))

  ipcMain.handle('agent:rejectChange', (_event, id: string) => app.approvals.reject(String(id)))

  ipcMain.handle('agent:rollbackChange', (_event, id: string) => app.approvals.rollback(String(id)))

  ipcMain.handle('agent:inbox', async () =>
    (await app.db.listInbox()).map((row) => ({
      id: row.id,
      taskId: row.conversation_id,
      title: row.title,
      body: row.body,
      createdAt: row.created_at,
      read: Boolean(row.read_at),
    })),
  )

  ipcMain.handle('agent:markInboxRead', (_event, id?: string) =>
    app.db.markInboxRead(typeof id === 'string' ? id : undefined),
  )

  ipcMain.handle('agent:schedules', () => app.scheduler.list())

  ipcMain.handle('agent:cancelSchedule', async (_event, name: string) => {
    await app.scheduler.cancel(String(name))
  })

  ipcMain.handle('agent:openExternal', (_event, url: string) => {
    if (/^https?:\/\//i.test(url)) return shell.openExternal(url)
    return undefined
  })
}
