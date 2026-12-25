/**
 * Thin HTTP + SSE client for Storage Agent Core `/v1/*` RPC API.
 * Mirrors the exact protocol that a future Native Shell (NSH) client uses.
 */

export interface RpcClientConfig {
  baseUrl: string
  token: string
}

export class RpcClient {
  constructor(private readonly cfg: RpcClientConfig) {}

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.cfg.token}`,
    }
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.cfg.baseUrl}${path}`, { headers: this.headers() })
    const data = await res.json()
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
    return data as T
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.cfg.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : '{}',
    })
    const data = await res.json()
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
    return data as T
  }

  async del<T>(path: string): Promise<T> {
    const res = await fetch(`${this.cfg.baseUrl}${path}`, {
      method: 'DELETE',
      headers: this.headers(),
    })
    const data = await res.json()
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
    return data as T
  }

  /** Stream a live agent turn via Server-Sent Events. */
  async streamTurn(
    sessionId: string,
    prompt: string,
    onEvent: (event: Record<string, unknown>) => void,
    model?: Record<string, unknown>,
  ): Promise<void> {
    const res = await fetch(
      `${this.cfg.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/turns`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ prompt, ...(model ? { model } : {}) }),
      },
    )
    if (!res.ok || !res.body) {
      const errText = await res.text()
      throw new Error(errText || `HTTP ${res.status}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split('\n\n')
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const dataLine = frame
          .split('\n')
          .find((l) => l.startsWith('data:'))
          ?.slice(5)
          .trim()
        if (!dataLine) continue
        try {
          onEvent(JSON.parse(dataLine) as Record<string, unknown>)
        } catch {
          // ignore partial frame
        }
      }
    }
  }
}
