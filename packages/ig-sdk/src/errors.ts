/** Structured Graph failure. Mutation requests are never automatically retried. */
export class InstagramApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly retryAfterMs?: number,
    /** Meta's own error.message / error.type (credential-like strings masked, 300 chars max). */
    public readonly metaMessage?: string,
    public readonly metaType?: string,
  ) { super(message); this.name = 'InstagramApiError'; }
  get tokenExpired(): boolean { return this.code === 190; }
  get rateLimited(): boolean { return this.status === 429 || [4, 17, 32, 613, 80002].includes(this.code ?? -1); }
  get retryable(): boolean { return this.rateLimited || this.status >= 500; }
}

/**
 * Why a request ended without a usable answer. None of these says whether Meta acted on it.
 * - timeout: no answer within the wait
 * - network: the connection failed
 * - unreadable_body: a success status whose body was not JSON
 * - missing_id: a success status and JSON body, but without the id the call must return
 */
export type InstagramTransportFailure = 'timeout' | 'network' | 'unreadable_body' | 'missing_id';

export class InstagramTransportError extends Error {
  readonly kind: InstagramTransportFailure;
  constructor(public readonly timedOut: boolean, kind?: InstagramTransportFailure) {
    super(timedOut ? 'Instagram request timed out; delivery outcome may be unknown' : 'Instagram request failed; delivery outcome may be unknown');
    this.name = 'InstagramTransportError';
    this.kind = timedOut ? 'timeout' : kind ?? 'network';
  }
}

/** Keep Meta's diagnostic text but never anything that looks like a credential. */
export function safeMetaText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const masked = value
    .replace(/(access_token|appsecret_proof|client_secret|token|secret)=([^&\s"']+)/gi, '$1=****')
    .replace(/\b(?:EAA|IGAA|IGQ|IGQV)[A-Za-z0-9_-]{8,}/g, '****')
    .replace(/[A-Za-z0-9_-]{40,}/g, '****')
    .replace(/\s+/g, ' ')
    .trim();
  return masked.length > 300 ? `${masked.slice(0, 299)}…` : masked;
}
