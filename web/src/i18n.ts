import type { LifecycleRule } from './types'

export type Lang = 'zh' | 'en'

const dict = {
  zh: {
    connections: '存储连接',
    addConnection: '连接云存储',
    noBuckets: '暂无可见存储桶',
    newBucket: '新建存储桶',
    removeConn: '移除连接',
    selectBucketHint: '在左侧选择一个存储桶开始浏览',
    home: '首页',
    objects: '文件',
    insights: '洞察',
    analytics: '空间成本',
    lakehouse: '数据湖',
    governance: '治理',
    diagnostics: '诊断工具',
    agent: 'Agent',
    transfers: '传输',
    changes: '变更记录',
    model: 'AI 模型',
    searchPlaceholder: '过滤当前目录...',
    searchAllPlaceholder: '全桶递归搜索 (回车)...',
    allBucket: '全桶',
    upload: '上传',
    copySync: '跨云同步',
    refresh: '刷新',
    newFolder: '新建目录',
    create: '创建',
    cancel: '取消',
    delete: '删除',
    copy: '拷贝',
    storageClass: '存储类型',
    preview: '预览',
    sqlQuery: 'SQL 查询',
    metadata: '元数据',
    versions: '版本',
    presign: '分享链接',
    download: '下载',
    askAi: '问 Agent',
    colName: '名称',
    colSize: '大小',
    colClass: '存储类型',
    colModified: '修改时间',
    objectsCount: '对象',
    emptyPrefix: '空目录 — 拖拽文件到此处即可上传',
    noSearchMatch: '未找到匹配对象',
    dropToUpload: '释放文件以上传到',
    selectedCount: '已选',
    loadMore: '加载更多对象 →',
    loadingMore: '正在加载...',
    runSql: '运行 SQL',
    runningSql: '查询中...',
    exportCsv: '导出 CSV',
    copyUri: '复制 URI',
    copyContent: '复制内容',
    copied: '已复制',
    addTag: '添加标签',
    noTags: '暂无标签',
    objectTags: '对象标签',
    noVersions: '该对象暂无历史版本记录。',
    undeleteAction: '恢复',
    // Space Analytics
    rescan: '重新扫描',
    smallFiles: '小文件 (<128 KiB)',
    treemapTitle: '各目录占多少',
    treemapSubtitle: '点目录看它里面。',
    smallFilesTag: '小文件多',
    sizeDistribution: '对象大小分布',
    storageClassesAndLargest: '存储类型与最大对象',
    topLargest: '体积最大对象',
    noObjectsInPrefix: '当前前缀下暂无对象。',
    // Lakehouse
    lakehouseTitle: '云端数据湖透视 (Delta Lake · Iceberg · Lance)',
    scanBucket: '扫描存储桶',
    scanningLakehouse: '正在发现 Delta / Iceberg / Lance 数据湖表...',
    noLakehouse: '当前路径未发现 Delta、Iceberg 或 Lance 表',
    noLakehouseHint:
      '请选择包含 _delta_log/、metadata/*.metadata.json 或 _versions/*.manifest 的存储桶或子前缀',
    healthy: '健康',
    healthUnknown: '状态未知',
    needsCompaction: '建议整理优化',
    metadataIncomplete:
      '元数据未能完整读取：文件数、大小和健康状态未知。下方的字段与历史可能不是最新。',
    'why_listing-truncated': '元数据文件太多，未能列完',
    'why_too-large': '元数据超过读取上限',
    'why_history-gap': '提交历史有缺失',
    'why_ambiguous-latest': '无法确定哪个版本是当前版本',
    'why_no-totals': '元数据里没有记录总数',
    why_unreadable: '有元数据文件无法读取',
    why_unsupported: '使用了暂不支持的表格式特性',
    filesUnknown: '文件数未知',
    sizeUnknown: '大小未知',
    coverageUnknown: '覆盖率未知',
    noLakehousePartial:
      '已扫描的目录中没有找到表，但并未扫描全部目录，表可能仍然存在。请进入更具体的子目录再扫描。',
    oldVersions: '旧版本',
    multipartUploads: '未完成的分片上传',
    deleteMarkers: '删除标记',
    unreadable: '未能读取',
    notInInventory: '此清单不包含',
    atLeast: '至少',
    otherPrefixes: '其余目录与文件',
    inventoryPartial: '只分析了清单的一部分，数字偏低',
    safeMaintenanceSql: '引擎原生安全维护命令',
    // Governance & Ops
    runAudit: '体检',
    bucketConfig: '桶设置',
    undelete: '误删恢复',
    corsProbe: 'CORS 探针',
    urlXray: 'URL 诊断',
    printPdf: '导出 PDF',
    allSev: '全部',
    criticalSev: '严重',
    highSev: '高危',
    mediumSev: '中危',
    zeroIssues: '没有发现问题',
    allPassed: '当前存储桶所有安全与成本巡检项均已通过。',
    previewSafeFix: '预览安全修复',
    undeleteTitle: '误删恢复',
    undeleteSubtitle: '开了版本控制的桶里，删掉的文件还能找回来。',
    restoreSelected: '恢复选中对象',
    restoreNow: '立即恢复',
    noDeleteMarkers: '这里没有可以找回的文件。',
    corsTitle: 'CORS 跨域预检探测 (HTTP OPTIONS)',
    runCorsTest: '执行跨域探测',
    probing: '探测中...',
    corsAllowed: '允许跨域访问',
    corsBlocked: '跨域被拦截',
    applyCorsFix: '预览并应用建议 CORS 规则',
    xrayTitle: '检查临时链接',
    decodeDiagnose: '解析并诊断',
    loadingConfig: '正在读取桶设置…',
    blockPublicAccess: '阻止公共访问',
    saveBpa: '保存',
    bucketPolicyJson: '桶策略',
    savePolicy: '保存策略',
    corsRulesJson: '跨域规则',
    saveCors: '保存规则',
    saving: '保存中...',
    // Agent & Modals
    noModelBanner:
      '所有浏览、预览、洞察、传输、审计与一键修复均可免费直接使用；配置模型即可启用 Agent',
    connectModel: '配置模型',
    askPlaceholder: '向 Agent 提问，自动感知当前桶与路径...',
    commandHint: '命令 / 问 Agent',
    commandPlaceholder: '搜索存储桶、命令，粘贴链接，或直接向 Agent 提问...',
    newChat: '新建对话',
    sessionHistory: '历史会话',
    recentSessions: '最近会话',
    noSessions: '暂无历史会话',
    quickActions: '快捷指令',
    reasoning: '思考过程',
    thinking: '思考中...',
    approvalRequired: '高危操作需人工确认',
    allowOnce: '仅本次允许',
    allowSession: '本会话允许',
    deny: '拒绝',
    askAiIntent: '交由 Agent 处理',
    openUriAction: '直接跳转到对象存储路径',
    xrayUrlAction: '检查这个临时链接',
    bootingEngine: '正在唤醒本地存储引擎...',
    bootRetry: '重新连接',
    connectModalTitle: '连接云对象存储',
    connectModalSub: '官方多云 SDK 直连 · 密钥保存在本机，仅当前用户可读',
    newConnTab: '新建连接',
    discoverTab: '自动导入本机凭证',
    noCredsFound: '未在 ~/.aws、~/.ossutilconfig、~/.cos.yaml、rclone.conf 或 ~/.mc 中发现凭证。',
    importBtn: '导入',
    testConn: '测试连通性',
    testingConn: '测试中...',
    saveConn: '保存连接',
    modelModalTitle: '配置 Agent 模型',
    verifyKey: '验证连通性',
    verifying: '验证中...',
    saveModel: '保存模型',
    copySyncTitle: '跨云流式同步',
    copySelectedTitle: '跨云拷贝选中对象',
    startTransfer: '开始流式传输',
    applying: '应用中...',
    transferQueueTitle: '后台传输队列',
    clearQueue: '清空',
    noTransfers: '暂无传输任务。',
    toggleSidebar: '收起/展开侧栏',
    switchLang: '切换语言',
    toggleTheme: '切换深浅主题',
  },
  en: {
    connections: 'Connections',
    addConnection: 'Connect Cloud',
    noBuckets: 'No buckets visible',
    newBucket: 'New Bucket',
    removeConn: 'Remove connection',
    selectBucketHint: 'Select a bucket on the left to begin',
    home: 'Home',
    objects: 'Files',
    insights: 'Insights',
    analytics: 'Space & Cost',
    lakehouse: 'Lakehouse',
    governance: 'Guard',
    diagnostics: 'Diagnostics',
    agent: 'Agent',
    transfers: 'Transfers',
    changes: 'Changes',
    model: 'AI Model',
    searchPlaceholder: 'Filter prefix...',
    searchAllPlaceholder: 'Recursive search (Enter)...',
    allBucket: 'All',
    upload: 'Upload',
    copySync: 'Copy / Sync',
    refresh: 'Refresh',
    newFolder: 'New Folder',
    create: 'Create',
    cancel: 'Cancel',
    delete: 'Delete',
    copy: 'Copy',
    storageClass: 'Storage Class',
    preview: 'Preview',
    sqlQuery: 'SQL Query',
    metadata: 'Metadata',
    versions: 'Versions',
    presign: 'Share URL',
    download: 'Download',
    askAi: 'Ask Agent',
    colName: 'Name',
    colSize: 'Size',
    colClass: 'Class',
    colModified: 'Modified',
    objectsCount: 'objects',
    emptyPrefix: 'Empty prefix — drop files here to upload',
    noSearchMatch: 'No matching objects found',
    dropToUpload: 'Drop files to upload to',
    selectedCount: 'selected',
    loadMore: 'Load More Objects →',
    loadingMore: 'Loading...',
    runSql: 'Run SQL',
    runningSql: 'Running...',
    exportCsv: 'Export CSV',
    copyUri: 'Copy URI',
    copyContent: 'Copy',
    copied: 'Copied',
    addTag: 'Add Tag',
    noTags: 'No tags',
    objectTags: 'Object Tags',
    noVersions: 'No version history available for this object.',
    undeleteAction: 'Undelete',
    // Space Analytics
    rescan: 'Rescan',
    smallFiles: 'Small Files (<128 KiB)',
    treemapTitle: 'What each folder takes',
    treemapSubtitle: 'Click a folder to look into it.',
    smallFilesTag: 'many small files',
    sizeDistribution: 'Object Size Distribution',
    storageClassesAndLargest: 'Storage Classes & Largest Objects',
    topLargest: 'Top Largest Objects',
    noObjectsInPrefix: 'No objects under this prefix.',
    // Lakehouse
    lakehouseTitle: 'Cloud Lakehouse Inspector (Delta Lake · Iceberg · Lance)',
    scanBucket: 'Scan Bucket',
    scanningLakehouse: 'Discovering Delta, Iceberg & Lance tables...',
    noLakehouse: 'No Delta, Iceberg, or Lance tables found',
    noLakehouseHint:
      'Select a bucket or prefix containing _delta_log/, metadata/*.metadata.json, or _versions/*.manifest',
    healthy: 'Healthy',
    healthUnknown: 'Health unknown',
    needsCompaction: 'Needs Optimization',
    metadataIncomplete:
      'Table metadata could not be read completely: file count, size and health are unknown. The schema and history below may be out of date.',
    'why_listing-truncated': 'Too many metadata files to list',
    'why_too-large': 'Metadata is larger than the read limit',
    'why_history-gap': 'The commit history has gaps',
    'why_ambiguous-latest': 'It is not clear which version is current',
    'why_no-totals': 'The metadata does not record totals',
    why_unreadable: 'A metadata file could not be read',
    why_unsupported: 'The table uses a format feature that is not supported',
    filesUnknown: 'file count unknown',
    sizeUnknown: 'size unknown',
    coverageUnknown: 'coverage unknown',
    noLakehousePartial:
      'No table was found in the folders that were scanned, but not all folders were scanned. Tables may still exist; open a more specific folder and scan again.',
    oldVersions: 'Old versions',
    multipartUploads: 'Incomplete uploads',
    deleteMarkers: 'delete markers',
    unreadable: 'could not be read',
    notInInventory: 'not in this inventory',
    atLeast: 'at least',
    otherPrefixes: 'All other folders and files',
    inventoryPartial: 'Only part of the inventory was read; numbers are too low',
    safeMaintenanceSql: 'Engine-Native Safe Maintenance Commands',
    // Governance & Ops
    runAudit: 'Audit',
    bucketConfig: 'Bucket settings',
    undelete: 'Deleted files',
    corsProbe: 'CORS Probe',
    urlXray: 'URL X-Ray',
    printPdf: 'Export PDF',
    allSev: 'All',
    criticalSev: 'Critical',
    highSev: 'High',
    mediumSev: 'Medium',
    zeroIssues: 'Zero issues detected',
    allPassed: 'All security and cost hygiene checks passed.',
    previewSafeFix: 'Preview Safe Fix',
    undeleteTitle: 'Deleted files',
    undeleteSubtitle: 'In a versioned bucket, what was deleted can come back.',
    restoreSelected: 'Restore Selected',
    restoreNow: 'Restore Now',
    noDeleteMarkers: 'Nothing was deleted here.',
    corsTitle: 'Live CORS Preflight Probe (HTTP OPTIONS)',
    runCorsTest: 'Run CORS Preflight Test',
    probing: 'Probing...',
    corsAllowed: 'CORS Allowed',
    corsBlocked: 'CORS Blocked',
    applyCorsFix: 'Preview & Apply Suggested CORS Rule',
    xrayTitle: 'Check a temporary link',
    decodeDiagnose: 'Decode & Diagnose',
    loadingConfig: 'Loading live bucket configuration...',
    blockPublicAccess: 'Block Public Access',
    saveBpa: 'Save BPA',
    bucketPolicyJson: 'Bucket Policy JSON',
    savePolicy: 'Save Policy',
    corsRulesJson: 'CORS Rules JSON',
    saveCors: 'Save CORS',
    saving: 'Saving...',
    // Agent & Modals
    noModelBanner:
      'All browsing, preview, Insights, transfers, audit & 1-click fixes work without AI; add a model to unlock Agent.',
    connectModel: 'Set Model',
    askPlaceholder: 'Ask Agent (aware of active bucket & prefix)...',
    commandHint: 'Command / Ask Agent',
    commandPlaceholder: 'Jump to bucket, paste URL, or ask Agent...',
    newChat: 'New Chat',
    sessionHistory: 'Session History',
    recentSessions: 'Recent Sessions',
    noSessions: 'No saved sessions yet',
    quickActions: 'Quick Actions',
    reasoning: 'Reasoning',
    thinking: 'Thinking...',
    approvalRequired: 'Approval Required',
    allowOnce: 'Allow once',
    allowSession: 'Allow session',
    deny: 'Deny',
    askAiIntent: 'Ask Agent',
    openUriAction: 'Jump to object storage path',
    xrayUrlAction: 'Check this temporary link',
    bootingEngine: 'Waking local storage engine...',
    bootRetry: 'Reconnect',
    connectModalTitle: 'Connect Cloud Object Storage',
    connectModalSub: 'Official SDK connections · keys stay on this computer, readable only by you',
    newConnTab: 'New Connection',
    discoverTab: 'Auto-Import Local Creds',
    noCredsFound:
      'No ambient credentials found in ~/.aws, ~/.ossutilconfig, ~/.cos.yaml, rclone.conf, or ~/.mc/config.json.',
    importBtn: 'Import',
    testConn: 'Test Connection',
    testingConn: 'Testing...',
    saveConn: 'Save Connection',
    modelModalTitle: 'Configure Agent Model',
    verifyKey: 'Verify Key',
    verifying: 'Verifying...',
    saveModel: 'Save Model',
    copySyncTitle: 'Cross-Cloud Streaming Prefix Sync',
    copySelectedTitle: 'Copy Selected Objects',
    startTransfer: 'Start Transfer',
    applying: 'Applying...',
    transferQueueTitle: 'Background Transfer Queue',
    clearQueue: 'Clear',
    noTransfers: 'No transfers yet.',
    toggleSidebar: 'Toggle Sidebar',
    switchLang: 'Switch Language',
    toggleTheme: 'Toggle Theme',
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

/** "2026-12-01 08:00" in the time of this computer: the same width in every row, in both languages. */
export function formatDateTime(iso?: string | number): string {
  const d = new Date(iso ?? Number.NaN)
  if (!Number.isFinite(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** A count with separators, the same in both languages. */
export const formatCount = (n: number) => n.toLocaleString('en-US')

const CLASS_ZH: Record<string, string> = {
  STANDARD: '标准',
  STANDARD_IA: '低频',
  IA: '低频',
  ONEZONE_IA: '单区低频',
  MAZ_STANDARD: '多 AZ 标准',
  MAZ_STANDARD_IA: '多 AZ 低频',
  INTELLIGENT_TIERING: '智能分层',
  GLACIER: '归档',
  GLACIER_IR: '归档（即时读取）',
  ARCHIVE: '归档',
  COLD: '冷存储',
  COLDARCHIVE: '冷归档',
  DEEPCOLDARCHIVE: '深度冷归档',
  DEEP_ARCHIVE: '深度归档',
}
/** What people call a storage class. The exact name of the cloud is its tooltip. */
export function classLabel(sc: string | undefined, lang: Lang): string {
  if (!sc) return ''
  const zh = CLASS_ZH[sc.toUpperCase()]
  return lang === 'zh' && zh ? zh : sc
}

export function formatTimeAgo(iso?: string, lang: Lang = 'zh'): string {
  if (!iso) return '—'
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(0, 16)
  if (ms < 60_000) return lang === 'zh' ? '刚刚' : 'just now'
  if (ms < 3600_000) {
    const m = Math.floor(ms / 60_000)
    return lang === 'zh' ? `${m} 分钟前` : `${m}m ago`
  }
  if (ms < 86400_000) {
    const h = Math.floor(ms / 3600_000)
    return lang === 'zh' ? `${h} 小时前` : `${h}h ago`
  }
  if (ms < 30 * 86400_000) {
    const d = Math.floor(ms / 86400_000)
    return lang === 'zh' ? `${d} 天前` : `${d}d ago`
  }
  return iso.slice(0, 10)
}

/** A lifecycle rule in one sentence. */
export function lifecycleText(r: LifecycleRule, lang: Lang): string {
  const zh = lang === 'zh'
  const parts = (r.transitions ?? []).map((x) => {
    const to = classLabel(x.storageClass, lang)
    const days = x.days
    if (days === undefined) return zh ? `到指定日期转为${to}` : `moves to ${to} on a set date`
    return zh ? `${days} 天后转为${to}` : `moves to ${to} after ${days} days`
  })
  if (r.expirationDays !== undefined)
    parts.push(zh ? `${r.expirationDays} 天后删除` : `is deleted after ${r.expirationDays} days`)
  if (r.noncurrentExpirationDays !== undefined)
    parts.push(
      zh
        ? `旧版本 ${r.noncurrentExpirationDays} 天后删除`
        : `old versions go after ${r.noncurrentExpirationDays} days`,
    )
  if (r.abortIncompleteMultipartDays !== undefined)
    parts.push(
      zh
        ? `没传完的上传 ${r.abortIncompleteMultipartDays} 天后清理`
        : `unfinished uploads go after ${r.abortIncompleteMultipartDays} days`,
    )
  const scope = r.prefix || (zh ? '整个桶' : 'The whole bucket')
  const what = parts.join(zh ? '，' : ', ') || (zh ? '其他操作，见云控制台' : 'see the console')
  const only = r.minObjectSizeBytes
    ? zh
      ? `（只管大于 ${formatBytes(r.minObjectSizeBytes)} 的对象）`
      : ` (only objects over ${formatBytes(r.minObjectSizeBytes)})`
    : ''
  return zh ? `${scope}：${what}${only}` : `${scope}: ${what}${only}`
}
