export type Lang = 'zh' | 'en'

const dict = {
  zh: {
    connections: '存储连接',
    addConnection: '连接云存储',
    autoImport: '自动导入本机凭证',
    buckets: '存储桶',
    objects: '对象浏览',
    analytics: '空间与成本',
    lakehouse: 'Lakehouse 表',
    governance: '审计与排障',
    copilot: 'AI Copilot',
    transfers: '传输队列',
    snapshots: '变更快照',
    model: 'AI 模型',
    searchPlaceholder: '过滤当前目录对象名...',
    upload: '上传',
    copySync: '跨云拷贝 / 同步',
    refresh: '刷新',
    newFolder: '新建目录',
    delete: '删除',
    storageClass: '改存储类型',
    preview: '内容预览',
    metadata: '元数据 & 标签',
    versions: '历史版本',
    presign: '生成分享链接',
    download: '下载',
    runAudit: '执行体检',
    printPdf: '导出 / 打印 PDF',
    undelete: '误删恢复',
    corsProbe: 'CORS 探针',
    urlXray: 'URL 403 X-Ray',
    noModelBanner:
      '未配置 AI 模型 — 所有浏览、预览、空间分析、传输、审计与一键修复均可免费直接使用',
    connectModel: '配置 AI 模型',
    askPlaceholder: '向 Copilot 提问（已自动关联当前桶与路径）...',
    commandHint: '命令面板',
  },
  en: {
    connections: 'Connections',
    addConnection: 'Connect Cloud',
    autoImport: 'Auto-Import Local Creds',
    buckets: 'Buckets',
    objects: 'Objects',
    analytics: 'Space & Cost',
    lakehouse: 'Lakehouse',
    governance: 'Audit & Ops',
    copilot: 'AI Copilot',
    transfers: 'Transfers',
    snapshots: 'Snapshots',
    model: 'AI Model',
    searchPlaceholder: 'Filter objects in prefix...',
    upload: 'Upload',
    copySync: 'Copy / Sync',
    refresh: 'Refresh',
    newFolder: 'New Folder',
    delete: 'Delete',
    storageClass: 'Storage Class',
    preview: 'Preview',
    metadata: 'Metadata & Tags',
    versions: 'Versions',
    presign: 'Share URL',
    download: 'Download',
    runAudit: 'Run Audit',
    printPdf: 'Export / Print PDF',
    undelete: 'Time-Travel Undelete',
    corsProbe: 'CORS Probe',
    urlXray: 'URL 403 X-Ray',
    noModelBanner:
      'No AI model set — all browsing, Parquet preview, Space Lens, Transfers, Audit & 1-click fixes work with zero AI key.',
    connectModel: 'Connect AI Model',
    askPlaceholder: 'Ask Copilot (aware of active bucket & prefix)...',
    commandHint: 'Command Palette',
  },
} as const

export type I18nKey = keyof typeof dict.zh

export function t(lang: Lang, key: I18nKey): string {
  return dict[lang][key]
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let i = 0
  let v = bytes
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`
}

export function formatTimeAgo(iso?: string): string {
  if (!iso) return '—'
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(0, 16)
  if (ms < 60_000) return 'just now'
  if (ms < 3600_000) return `${Math.floor(ms / 60_000)}m ago`
  if (ms < 86400_000) return `${Math.floor(ms / 3600_000)}h ago`
  if (ms < 30 * 86400_000) return `${Math.floor(ms / 86400_000)}d ago`
  return iso.slice(0, 10)
}
