import { InstagramHarnessError } from './errors.js'

interface HttpClientConfig {
  baseUrl: string
  apiKey: string
  /** Caller-chosen deadline; undefined = per-request default (30s unless the endpoint asks for more). */
  timeout?: number
  /** Scope every request to this IG account (multi-account deploys). */
  accountId?: string
}

export class HttpClient {
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly timeout?: number
  private readonly accountId?: string

  constructor(config: HttpClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '')
    this.apiKey = config.apiKey
    this.timeout = config.timeout
    this.accountId = config.accountId
  }

  async get<T = unknown>(path: string): Promise<T> {
    return this.request<T>('GET', path)
  }

  /** defaultTimeoutMs is the deadline for slow endpoints when the caller configured none. */
  async post<T = unknown>(path: string, body?: unknown, options: { defaultTimeoutMs?: number } = {}): Promise<T> {
    return this.request<T>('POST', path, body, options.defaultTimeoutMs)
  }

  async put<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, body)
  }

  async patch<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body)
  }

  async delete<T = unknown>(path: string): Promise<T> {
    return this.request<T>('DELETE', path)
  }

  private async request<T>(method: string, path: string, body?: unknown, defaultTimeoutMs = 30_000): Promise<T> {
    const scopedPath = this.accountId
      ? `${path}${path.includes('?') ? '&' : '?'}account_id=${encodeURIComponent(this.accountId)}`
      : path
    const url = `${this.baseUrl}${scopedPath}`
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    }

    const options: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeout ?? defaultTimeoutMs),
    }

    if (body !== undefined) {
      options.body = JSON.stringify(body)
    }

    const res = await fetch(url, options)

    if (!res.ok) {
      let errorMessage = `HTTP ${res.status}`
      try {
        const errorBody = (await res.json()) as { error?: string }
        if (errorBody.error) errorMessage = errorBody.error
      } catch {
        // ignore parse errors
      }
      throw new InstagramHarnessError(errorMessage, res.status, `${method} ${path}`)
    }

    return res.json() as Promise<T>
  }
}
