/** Why a temporary link does not work. It is read here and sent nowhere. */
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, messageOf, serverText } from '../api'
import { type Lang, t } from '../i18n'
import { Dialog } from './Dialog'

export function LinkCheckDialog(props: {
  lang: Lang
  /** Checked at once. */
  initial?: string
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
  onClose: () => void
}) {
  const [url, setUrl] = useState(props.initial ?? '')
  const [result, setResult] = useState<Record<string, any> | null>(null)
  const [busy, setBusy] = useState(false)
  const notify = useRef(props.onNotify)
  notify.current = props.onNotify
  const abortRef = useRef<AbortController | null>(null)
  const seqRef = useRef(0)

  const check = useCallback(async (text: string) => {
    if (!text.trim()) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++seqRef.current
    setBusy(true)
    setResult(null)
    try {
      const next = await apiJson<Record<string, any>>('/api/explain-url', {
        method: 'POST',
        body: JSON.stringify({ url: text.trim() }),
        signal: ctrl.signal,
      })
      if (seq !== seqRef.current) return
      setResult(next)
    } catch (err) {
      if (ctrl.signal.aborted || seq !== seqRef.current) return
      notify.current(messageOf(err), 'err')
    } finally {
      if (seq === seqRef.current) setBusy(false)
    }
  }, [])
  const { initial } = props
  useEffect(() => {
    if (initial) void check(initial)
    return () => {
      seqRef.current++
      abortRef.current?.abort()
    }
  }, [initial, check])

  return (
    <Dialog
      testId="link-check"
      label={t(props.lang, 'xrayTitle')}
      title={t(props.lang, 'xrayTitle')}
      width="max-w-2xl"
      closable={!busy}
      onClose={props.onClose}
    >
      <div className="space-y-4 overflow-y-auto p-5">
        <div className="space-y-3">
          <textarea
            rows={3}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={
              props.lang === 'zh'
                ? '粘贴任意 AWS S3 / R2 / OSS / MinIO 预签名 URL...'
                : 'Paste any AWS S3 / R2 / OSS / MinIO Presigned URL (X-Amz-Algorithm=AWS4-HMAC-SHA256...)'
            }
            className="field font-code w-full !h-auto p-3"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void check(url)}
            className="btn-primary"
          >
            {busy ? t(props.lang, 'probing') : t(props.lang, 'decodeDiagnose')}
          </button>
        </div>
        {result && (
          <div className="surface-card space-y-4 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold">
                {result.status === 'expired' || result.valid === false ? (
                  <XCircle className="h-4.5 w-4.5 text-rose-500" />
                ) : result.status === 'not-yet-valid' ? (
                  <AlertTriangle className="h-4.5 w-4.5 text-amber-500" />
                ) : (
                  <CheckCircle2 className="h-4.5 w-4.5 text-emerald-500" />
                )}
                <span>
                  {result.status === 'expired'
                    ? props.lang === 'zh'
                      ? '链接已过期'
                      : 'Presigned URL expired'
                    : result.status === 'not-yet-valid'
                      ? props.lang === 'zh'
                        ? '签名尚未生效'
                        : 'Presigned URL not yet valid'
                      : result.valid === false
                        ? props.lang === 'zh'
                          ? '签名格式异常'
                          : 'Invalid presigned URL'
                        : props.lang === 'zh'
                          ? '预签名结构正常'
                          : 'Valid presigned URL'}
                </span>
              </div>
              {result.scheme && (
                <span
                  className="rounded-md px-2 py-0.5 font-mono-num text-[11px]"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {String(result.scheme)}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
              {[
                [props.lang === 'zh' ? '主机 / 桶' : 'Host / Bucket', result.bucket || result.host],
                [props.lang === 'zh' ? '对象键' : 'Object Key', result.key],
                [props.lang === 'zh' ? '区域' : 'Region', result.region],
                [props.lang === 'zh' ? '过期时间' : 'Expires At', result.expiresAt],
                [
                  props.lang === 'zh' ? '剩余时长' : 'Remaining',
                  serverText(result.humanTimeDelta ?? '') ||
                    (result.expiresInSeconds != null ? `${result.expiresInSeconds}s` : ''),
                ],
                [
                  props.lang === 'zh' ? '签名头' : 'Signed Headers',
                  Array.isArray(result.signedHeaders)
                    ? result.signedHeaders.join(', ')
                    : result.signedHeaders,
                ],
              ]
                .filter(([, val]) => val !== undefined && val !== null && val !== '')
                .map(([label, val]) => (
                  <div key={String(label)} className="min-w-0">
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {label}
                    </div>
                    <div
                      className="mt-0.5 truncate font-mono-num text-xs font-medium"
                      title={String(val)}
                    >
                      {String(val)}
                    </div>
                  </div>
                ))}
            </div>
            {Array.isArray(result.issues) && result.issues.length > 0 && (
              <div className="space-y-2">
                {result.issues.map(
                  (
                    issue: {
                      severity?: string
                      code?: string
                      message?: string
                      fix?: string
                    },
                    i: number,
                  ) => {
                    const tone =
                      issue.severity === 'critical'
                        ? 'border-rose-500/25 bg-rose-500/8 text-rose-700 dark:text-rose-300'
                        : issue.severity === 'warning'
                          ? 'border-amber-500/25 bg-amber-500/8 text-amber-700 dark:text-amber-300'
                          : 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    return (
                      <div
                        key={issue.code || i}
                        className={`space-y-1 rounded-xl border px-3.5 py-2.5 text-xs ${tone}`}
                      >
                        <div className="font-medium">
                          {issue.code ? `[${issue.code}] ` : ''}
                          {serverText(issue.message ?? '')}
                        </div>
                        {issue.fix && (
                          <div className="text-xs opacity-90">
                            {props.lang === 'zh' ? '修复建议：' : 'Fix: '}
                            {serverText(issue.fix)}
                          </div>
                        )}
                      </div>
                    )
                  },
                )}
              </div>
            )}
            <details className="text-xs">
              <summary
                className="cursor-pointer select-none font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                {props.lang === 'zh' ? '查看原始解析 JSON' : 'Show raw decoded JSON'}
              </summary>
              <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded-xl border p-3 font-mono-num text-[11px] leading-relaxed">
                {JSON.stringify(result, null, 2)}
              </pre>
            </details>
          </div>
        )}
      </div>
    </Dialog>
  )
}
