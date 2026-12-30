import { Check, Copy, Minus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { apiJson, copyToClipboard, messageOf, serverText } from '../api'
import type { Lang } from '../i18n'
import { Dialog } from './Dialog'

interface Item {
  what: string
  result: 'ok' | 'failed' | 'unsupported' | 'skipped'
  detail: string
}
interface Checkup {
  version: string
  checkedAt: string
  provider: string
  region: string
  endpoint: string
  items: Item[]
}

const asText = (r: Checkup) =>
  [
    `Storage Agent ${r.version} · ${r.provider} · ${r.region} · ${r.endpoint} · ${r.checkedAt}`,
    ...r.items.map((i) => `[${i.result}] ${i.what}: ${i.detail}`),
  ].join('\n')

/** What can be read through one connection, and what the provider answers where it cannot. */
export function CheckupDialog(props: {
  lang: Lang
  conn: string
  bucket?: string
  onClose: () => void
}) {
  const { conn, bucket } = props
  const zh = props.lang === 'zh'
  const [report, setReport] = useState<Checkup | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const stop = new AbortController()
    const query = bucket ? `?bucket=${encodeURIComponent(bucket)}` : ''
    apiJson<Checkup>(`/api/connections/${encodeURIComponent(conn)}/checkup${query}`, {
      signal: stop.signal,
    })
      .then(setReport)
      .catch((err) => {
        if (!stop.signal.aborted) setError(messageOf(err))
      })
    return () => stop.abort()
  }, [conn, bucket])

  const failed = report?.items.filter((i) => i.result === 'failed').length ?? 0
  return (
    <Dialog
      label={zh ? '连接体检' : 'Connection check'}
      title={zh ? `连接体检：${conn}` : `Connection check: ${conn}`}
      subtitle={
        zh
          ? '逐项试读，不写入任何内容。写入权限没有检查。'
          : 'Tries each read and writes nothing. Write permissions are not checked.'
      }
      width="max-w-xl"
      onClose={props.onClose}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-[12.5px]" aria-live="polite">
        {error && <div className="text-rose-500">{serverText(error)}</div>}
        {!error && !report && (
          <div style={{ color: 'var(--text-muted)' }}>
            {zh ? '正在逐项检查…' : 'Checking one by one…'}
          </div>
        )}
        {report && (
          <>
            <div className="mb-3 font-medium">
              {failed === 0
                ? zh
                  ? '这个连接能读的都正常'
                  : 'Everything this connection offers can be read'
                : zh
                  ? `${failed} 项读不到`
                  : `${failed} could not be read`}
            </div>
            <ul className="space-y-2" data-testid="checkup-items">
              {report.items.map((i) => (
                <li key={i.what} className="flex gap-2.5">
                  {i.result === 'ok' ? (
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  ) : i.result === 'failed' ? (
                    <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
                  ) : (
                    <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-50" />
                  )}
                  <div className="min-w-0">
                    <div className={i.result === 'failed' ? 'font-medium' : ''}>
                      {serverText(i.what)}
                    </div>
                    <div className="break-words" style={{ color: 'var(--text-muted)' }}>
                      {serverText(i.detail)}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {report && (
        <div
          className="flex shrink-0 items-center justify-between gap-3 border-t px-5 py-3 text-[11.5px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <span>
            {zh
              ? '复制的内容不含密钥、账号、桶名、对象名和你自己的地址。'
              : 'The copy has no keys, accounts, bucket or object names, or addresses of your own.'}
          </span>
          <button
            type="button"
            className="btn-primary flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 font-medium"
            onClick={() => void copyToClipboard(asText(report)).then(setCopied)}
          >
            <Copy className="h-3.5 w-3.5" />
            {copied ? (zh ? '已复制' : 'Copied') : zh ? '复制结果' : 'Copy result'}
          </button>
        </div>
      )}
    </Dialog>
  )
}
