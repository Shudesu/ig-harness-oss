import type {
  Tag,
  CommentRule,
  ApiResponse,
  StaffMember,
} from '@ig-harness/shared'

// Cloud tenants share one static build and call their own origin. Standalone
// Pages builds must still specify the API destination explicitly.
export const API_URL = process.env.NEXT_PUBLIC_API_URL || (process.env.NEXT_PUBLIC_SAME_ORIGIN_API === '1' ? '' : undefined)
if (API_URL === undefined) {
  throw new Error(
    'NEXT_PUBLIC_API_URL is not set. Build cannot proceed without a valid API URL. ' +
    'Set it in .env.production (local) or GitHub Secrets (CI), or use NEXT_PUBLIC_SAME_ORIGIN_API=1 for a same-origin Cloud build.'
  )
}

export type AdminSession = { staff: { id: string; name: string; role: string }; csrfToken: string | null }
export function clearLegacyCredentials(): void {
  if (typeof window === 'undefined') return
  for (const key of ['lh_api_key', 'igh_api_key']) { localStorage.removeItem(key); sessionStorage.removeItem(key) }
}
function rememberSession(data: AdminSession): void {
  clearLegacyCredentials()
  if (!data.csrfToken) throw new Error('セッションCookieを確認できません。再ログインしてください。')
  sessionStorage.setItem('ih_csrf', data.csrfToken)
  sessionStorage.setItem('igh_staff_name', data.staff.name)
  sessionStorage.setItem('igh_staff_role', data.staff.role)
}
export async function loginAdmin(apiKey: string): Promise<void> {
  clearLegacyCredentials()
  const response = await fetchApi<{ data: AdminSession }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ apiKey }) })
  rememberSession(response.data)
  // Confirm cookies survived the cross-site response before entering the UI.
  try { await restoreAdminSession() } catch { throw new Error('ログインCookieを確認できません。ブラウザのCookie設定、または管理画面とAPIのドメイン構成を確認してください。') }
}
export async function restoreAdminSession(): Promise<AdminSession> {
  clearLegacyCredentials()
  const response = await fetchApi<{ data: AdminSession }>('/api/auth/session')
  rememberSession(response.data)
  return response.data
}
export async function logoutAdmin(): Promise<void> {
  await fetchApi('/api/auth/logout', { method: 'POST' })
  for (const key of ['ih_csrf','igh_staff_name','igh_staff_role']) sessionStorage.removeItem(key)
  clearLegacyCredentials()
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

// --- account scoping ---------------------------------------------------
let currentAccountId: string | null = null
export function setApiAccountId(id: string | null) { currentAccountId = id }

// Shared resources are account-agnostic; everything else gets ?account_id=.
const ACCOUNT_AGNOSTIC = ['/api/auth', '/api/accounts', '/api/cloud-connect', '/api/staff', '/api/images', '/api/line-connections', '/api/integrations', '/api/health']

function withAccount(path: string): string {
  if (!currentAccountId) return path
  if (ACCOUNT_AGNOSTIC.some((p) => path.startsWith(p))) return path
  return `${path}${path.includes('?') ? '&' : '?'}account_id=${encodeURIComponent(currentAccountId)}`
}

export async function fetchApi<T>(path: string, options?: RequestInit): Promise<T> {
  const headers = new Headers(options?.headers)
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const method = (options?.method ?? 'GET').toUpperCase()
  if (!['GET','HEAD','OPTIONS'].includes(method) && typeof window !== 'undefined') {
    const csrf = sessionStorage.getItem('ih_csrf')
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  const res = await fetch(`${API_URL}${withAccount(path)}`, { ...options, credentials: 'include', headers })
  if (!res.ok) {
    // Surface the server's `error` field when possible — otherwise operators
    // only see "API error: 400" with no hint why validation failed.
    let detail = ''
    try {
      const body = await res.clone().json() as { error?: string }
      if (body && typeof body.error === 'string') detail = body.error
    } catch {
      try {
        detail = (await res.text()).slice(0, 200)
      } catch {
        // ignore
      }
    }
    const message = detail ? `API error ${res.status}: ${detail}` : `API error: ${res.status}`
    throw new ApiError(res.status, message)
  }
  return res.json() as Promise<T>
}

// ── Follower types (serialized by the worker's friends route) ──

export interface FollowerApi {
  id: string
  igsid: string | null
  username: string | null
  displayName: string | null
  pictureUrl: string | null
  isFollowing: boolean
  score: number
  metadata: Record<string, unknown>
  createdAt: string
  updatedAt: string
  tags: Tag[]
}

export type FollowerListResponse = {
  items: FollowerApi[]
  total: number
  page: number
  limit: number
  hasNextPage: boolean
}

export type FollowerListParams = {
  offset?: string
  limit?: string
  tagId?: string
  search?: string
}

// ── Engagement Gate (Campaign) types — wire format is snake_case ──

export interface GateAnalytics {
  triggered: number
  cta_sent: number
  pending_follow: number
  delivered: number
  dropped: number
  follow_rate: number
  line_linked: number
  clicks_total: number
  clicks_unique: number
}

export interface EngagementGate {
  id: string
  name: string
  status: 'active' | 'paused' | 'archived'
  trigger_type: 'comment_on_post' | 'dm_keyword' | 'story_mention'
  target_post_id: string | null
  trigger_keyword: string | null
  require_follow: number
  initial_dm_text: string
  initial_dm_button_label: string
  follow_reminder_dm_text: string
  follow_reminder_button_label: string
  reward_dm_text: string
  reward_url: string | null
  max_loops: number
  initial_dm_rich_message_id?: string | null
  reward_dm_rich_message_id?: string | null
  follow_reminder_dm_rich_message_id?: string | null
  comment_reply_text?: string | null
  /** 'thread' = reply under the comment (default), 'mention' = new @username comment. */
  comment_reply_mode?: CommentReplyMode | null
  followup_dm_sequence?: string | null
  /** LINE Harness cross-link binding. When set, reward DM URLs are auto
   *  rewritten through a LINE Harness tracked link so IG↔LINE userId is
   *  captured on click. */
  line_connection_id?: string | null
  line_pool_slug?: string | null
  line_tracked_link_short?: string | null
  target_post_ids?: string[]
  analytics?: GateAnalytics
}

/** Map returned by GET /api/engagement-gates/post-coverage */
export type PostCoverage = Record<
  string,
  Array<{ gate_id: string; gate_name: string; status: string }>
>


export type RichMessageKind = 'cta' | 'reward' | 'reminder' | 'generic'

export type RichMessageButton =
  | { type: 'postback'; label: string; payload: string }
  | { type: 'url'; label: string; url: string }

export type RichMessageBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string; alt?: string }
  | {
      type: 'card'
      title: string
      subtitle?: string
      image_url?: string
      default_url?: string
      buttons: RichMessageButton[]
    }
  | {
      type: 'carousel'
      cards: Array<{
        title: string
        subtitle?: string
        image_url?: string
        default_url?: string
        buttons: RichMessageButton[]
      }>
    }
  | {
      type: 'quick_replies'
      text: string
      replies: Array<{ label: string; payload: string }>
    }

export interface RichMessage {
  id: string
  name: string
  kind: RichMessageKind
  blocks: RichMessageBlock[]
  created_at: string
  updated_at: string
}

export const richMessagesApi = {
  list: async (params: { limit?: number; kind?: RichMessageKind } = {}): Promise<RichMessage[]> => {
    const qs = new URLSearchParams()
    // Backend default is 50; pass the max supported (200) so management
    // screens and usage-scan code see every row without bespoke pagination.
    qs.set('limit', String(Math.min(params.limit ?? 200, 200)))
    if (params.kind) qs.set('kind', params.kind)
    const res = await fetchApi<ApiResponse<RichMessage[]>>(`/api/rich-messages?${qs.toString()}`)
    return res.data ?? []
  },
  get: async (id: string): Promise<RichMessage | null> => {
    try {
      const res = await fetchApi<ApiResponse<RichMessage>>(`/api/rich-messages/${id}`)
      return res.data ?? null
    } catch (err) {
      // Only collapse a genuine 404 to null — auth failures, 500s, and
      // network errors should surface to the caller.
      if (err instanceof ApiError && err.status === 404) return null
      throw err
    }
  },
  create: async (input: { name: string; kind: RichMessageKind; blocks: RichMessageBlock[] }): Promise<RichMessage> => {
    const res = await fetchApi<ApiResponse<RichMessage>>('/api/rich-messages', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    if (!res.data) throw new Error(res.error || 'Failed to create rich message')
    return res.data
  },
  update: async (
    id: string,
    patch: Partial<{ name: string; kind: RichMessageKind; blocks: RichMessageBlock[] }>,
  ): Promise<RichMessage> => {
    const res = await fetchApi<ApiResponse<RichMessage>>(`/api/rich-messages/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
    if (!res.data) throw new Error(res.error || 'Failed to update rich message')
    return res.data
  },
  remove: async (id: string, force = false): Promise<void> => {
    const suffix = force ? '?force=1' : ''
    await fetchApi<ApiResponse<null>>(`/api/rich-messages/${id}${suffix}`, { method: 'DELETE' })
  },
  testSend: async (
    id: string,
    body: { to_igsid: string; reward_url?: string; follower_username?: string },
  ): Promise<{ sent_blocks: number; sent_at: string }> => {
    const res = await fetchApi<ApiResponse<{ sent_blocks: number; sent_at: string }>>(
      `/api/rich-messages/${id}/test-send`,
      { method: 'POST', body: JSON.stringify(body) },
    )
    if (!res.data) throw new Error(res.error || 'test-send failed')
    return res.data
  },
}

export interface UploadedImageItem {
  key: string
  url: string
  size: number
  uploaded: string
  content_type: string
  original_filename?: string
}

export interface MediaItem {
  id: string
  caption?: string
  media_type: string
  media_product_type?: string
  media_url?: string
  thumbnail_url?: string
  permalink: string
  timestamp: string
}

export const postsApi = {
  listMyMedia: async (
    params: { productType?: 'REELS' | 'FEED' | 'STORY' | 'all'; limit?: number } = {},
  ): Promise<MediaItem[]> => {
    const qs = new URLSearchParams()
    if (params.productType) qs.set('product_type', params.productType)
    if (params.limit) qs.set('limit', String(params.limit))
    const res = await fetchApi<ApiResponse<MediaItem[]>>(
      `/api/posts/my-media${qs.toString() ? `?${qs.toString()}` : ''}`,
    )
    return res.data ?? []
  },
}

// ── Instagram accounts (multi-account management) ──

export interface IgAccountSummary {
  id: string
  igUserId: string
  username: string | null
  /** Masked by the worker (`****` + last 4 chars) — never the full token. */
  accessToken: string
  /** Epoch seconds, or null when the expiry has not been fetched yet. */
  tokenExpiresAt: number | null
  hasAppSecret: boolean
  hasVerifyToken: boolean
  isActive: boolean
  isDefault: boolean
  /** instagram_login = Instagramログイン（IGAA…）/ facebook_login = 統合ログイン（EAA…） */
  connectionType?: 'instagram_login' | 'facebook_login'
  pageId?: string | null
  createdAt: string
  updatedAt: string
  /** Last saved connection check (null = never checked). */
  connection?: ConnectionReport | null
  /** B-04: real token inspection from GET /debug_token (null = never run). */
  tokenDebug?: {
    checkedAt: string
    status: 'ok' | 'unknown'
    isValid?: boolean | null
    appId?: string | null
    /** Epoch seconds; 0 = 無期限. */
    expiresAt?: number | null
    dataAccessExpiresAt?: number | null
    scopes?: string[]
    missingScopes?: string[]
    error?: string
  } | null
}

export type CheckState = 'ok' | 'missing' | 'error' | 'skipped' | 'unknown'

export interface ConnectionReport {
  checkedAt: string
  ok: boolean
  /** true when some check timed out / could not reach Meta (確認できず) and none is a confirmed failure */
  inconclusive?: boolean
  /** Added by POST connection-check: Meta-app-side field subscription (null = could not be read). */
  appWebhook?: AppWebhookReport | null
  profile: { state: CheckState; username?: string | null; message?: string | null }
  webhook: {
    state: CheckState
    fields: string[]
    missingFields: string[]
    subscribedNow: boolean
    message?: string | null
  }
  permissions: {
    comments: { state: CheckState; message?: string | null }
    messages: { state: CheckState; message?: string | null }
  }
}

/** Meta-app-side webhook field subscription (GET /{app-id}/subscriptions), distinct from the account's subscribed_apps. */
export interface AppWebhookReport {
  checkedAt: string
  status: 'ok' | 'fail' | 'unknown'
  appId: string | null
  callbackUrl: string | null
  missingFields: string[]
  callbackMatches: boolean | null
  message?: string | null
}

export type IgAccountCreateResult = IgAccountSummary & { connection?: ConnectionReport | null }

export const accountsApi = {
  list: async (): Promise<IgAccountSummary[]> => {
    const res = await fetchApi<ApiResponse<IgAccountSummary[]>>('/api/accounts')
    return res.data ?? []
  },
  create: async (input: {
    igUserId?: string
    accessToken: string
    username?: string
    appSecret?: string
    verifyToken?: string
    subscribeWebhooks?: boolean
  }): Promise<IgAccountCreateResult> => {
    const res = await fetchApi<ApiResponse<IgAccountCreateResult>>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    if (!res.data) throw new Error(res.error || 'アカウントの追加に失敗しました')
    return res.data
  },
  update: async (
    id: string,
    patch: Partial<{
      username: string
      accessToken: string
      appSecret: string
      verifyToken: string
      isActive: boolean
    }>,
  ): Promise<IgAccountSummary> => {
    const res = await fetchApi<ApiResponse<IgAccountSummary>>(`/api/accounts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
    if (!res.data) throw new Error(res.error || 'アカウントの更新に失敗しました')
    return res.data
  },
  connection: async (id: string): Promise<ConnectionReport | null> => {
    const res = await fetchApi<ApiResponse<ConnectionReport | null>>(`/api/accounts/${encodeURIComponent(id)}/connection`)
    return res.data ?? null
  },
  connectionCheck: async (id: string, subscribe = false): Promise<ConnectionReport> => {
    const res = await fetchApi<ApiResponse<ConnectionReport>>(
      `/api/accounts/${encodeURIComponent(id)}/connection-check`,
      { method: 'POST', body: JSON.stringify({ subscribe }) },
    )
    if (!res.data) throw new Error(res.error || '接続チェックに失敗しました')
    return res.data
  },
  appWebhook: async (id: string): Promise<AppWebhookReport | null> => {
    const res = await fetchApi<ApiResponse<AppWebhookReport>>(`/api/accounts/${encodeURIComponent(id)}/app-webhook`)
    return res.data ?? null
  },
  subscribeWebhooks: async (id: string): Promise<{ connectionType: string; node: string; fields: string[] }> => {
    const res = await fetchApi<ApiResponse<{ connectionType: string; node: string; fields: string[] }>>(`/api/accounts/${id}/subscribe-webhooks`, { method: 'POST' })
    if (!res.data) throw new Error(res.error || 'Webhook購読に失敗しました')
    return res.data
  },
}

// ── Health snapshot (GET /api/health) ──

export interface AccountHealthApi {
  account_id: string
  username: string | null
  token_expires_at: number | null
  token_days_left: number | null
  token_api_ok: boolean | null
  token_api_checked_at: string | null
  token_api_reason?: string | null
  last_webhook_event_at: string | null
  dm_failures_today: number
  graph_usage?: Record<string, number> | null
  graph_backoff_until?: string | null
  connection?: ConnectionReport | null
}

export interface HealthSnapshotApi {
  ok: boolean
  checked_at: string
  accounts: AccountHealthApi[]
  dm_sent_24h: number
  cron_last_run_at: string | null
  db_ok: boolean
}

export const healthApi = {
  get: async (): Promise<HealthSnapshotApi | null> => {
    const res = await fetchApi<ApiResponse<HealthSnapshotApi>>('/api/health')
    return res.data ?? null
  },
}

// ── Delivery failure log (GET /api/delivery-failures) ──

export type DeliveryFailureSource =
  | 'public_reply'
  | 'private_reply'
  | 'dm'
  | 'webhook'
  | 'broadcast'
  | 'scenario'
  | 'account_setup'

export const DELIVERY_FAILURE_SOURCE_LABELS: Record<DeliveryFailureSource, string> = {
  public_reply: '公開返信',
  private_reply: 'コメントDM',
  dm: 'DM',
  webhook: 'Webhook',
  broadcast: '一斉配信',
  scenario: 'シナリオ',
  account_setup: 'アカウント設定',
}

export interface DeliveryFailure {
  id: string
  source: DeliveryFailureSource | string
  stage: string | null
  refId: string | null
  followerId: string | null
  username: string | null
  errorCode: number | null
  errorSubcode: number | null
  httpStatus: number | null
  message: string | null
  hint: string | null
  createdAt: string
}

export const deliveryFailuresApi = {
  list: async (params: { source?: string; limit?: number } = {}): Promise<DeliveryFailure[]> => {
    const qs = new URLSearchParams()
    if (params.source) qs.set('source', params.source)
    if (params.limit) qs.set('limit', String(Math.max(1, Math.min(200, params.limit))))
    const q = qs.toString()
    const res = await fetchApi<ApiResponse<DeliveryFailure[]>>(`/api/delivery-failures${q ? `?${q}` : ''}`)
    return res.data ?? []
  },
}

// ── Comment rules: public reply fields + delivery log ──

export type CommentReplyMode = 'thread' | 'mention'

export const COMMENT_REPLY_MODE_LABELS: Record<CommentReplyMode, string> = {
  thread: 'スレッド返信（推奨）',
  mention: '@付き新規コメント',
}

/** Wire shape of a comment rule including the public-reply fields. */
export type CommentRuleApi = CommentRule & {
  /** null = default text, '' = no public reply. */
  replyText?: string | null
  replyMode?: CommentReplyMode
}

export type CommentRuleInput = Omit<CommentRule, 'id' | 'createdAt' | 'updatedAt'> & {
  replyText?: string | null
  replyMode?: CommentReplyMode
}

export interface CommentRuleDelivery {
  id: string | number
  status: string
  reason: string | null
  deliveryMode: string | null
  errorCode: number | null
  errorSubcode: number | null
  errorMessage?: string | null
  username: string | null
  publicReplyStatus?: 'sent' | 'failed' | null
  publicReplyErrorCode?: number | null
  publicReplyErrorMessage?: string | null
  replyMode?: CommentReplyMode | null
  createdAt?: string | null
}

// ── Broadcasts ──

export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'sent'

export interface BroadcastApi {
  id: string
  name: string
  messageType: 'text' | 'image' | 'template' | 'quick_reply'
  /** JSON string, e.g. {"text":"..."} */
  body: string
  /** JSON string {"tagId": "..."} or null */
  tagFilter: string | null
  status: BroadcastStatus
  scheduledAt: string | null
  sentAt: string | null
  totalSent: number
  createdAt: string
  updatedAt: string
  deliverySummary?: Array<{
    status: string
    reason: string | null
    errorCode: number | null
    errorSubcode: number | null
    count: number
  }>
}

export const broadcastsApi = {
  list: async (): Promise<BroadcastApi[]> => {
    const res = await fetchApi<ApiResponse<BroadcastApi[]>>('/api/broadcasts')
    return res.data ?? []
  },
  get: async (id: string): Promise<BroadcastApi> => {
    const res = await fetchApi<ApiResponse<BroadcastApi>>(`/api/broadcasts/${encodeURIComponent(id)}`)
    if (!res.data) throw new Error(res.error || '配信の取得に失敗しました')
    return res.data
  },
  createText: async (input: { name: string; text: string; tagId?: string | null }): Promise<BroadcastApi> => {
    const res = await fetchApi<ApiResponse<BroadcastApi>>('/api/broadcasts', {
      method: 'POST',
      body: JSON.stringify({
        name: input.name,
        messageType: 'text',
        body: JSON.stringify({ text: input.text }),
        tagFilter: input.tagId ? JSON.stringify({ tagId: input.tagId }) : null,
      }),
    })
    if (!res.data) throw new Error(res.error || '下書きの作成に失敗しました')
    return res.data
  },
  send: async (id: string): Promise<BroadcastApi | null> => {
    const res = await fetchApi<ApiResponse<BroadcastApi | null>>(
      `/api/broadcasts/${encodeURIComponent(id)}/send`,
      { method: 'POST' },
    )
    return res.data ?? null
  },
  remove: async (id: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/broadcasts/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },
}

// ── Forms ──

export interface FormField {
  name: string
  label: string
  type: 'text' | 'email' | 'tel' | 'textarea' | 'select'
  required?: boolean
  options?: string[]
}

export interface FormApi {
  id: string
  name: string
  description: string | null
  fields: FormField[]
  onSubmitTagId: string | null
  onSubmitScenarioId: string | null
  onSubmitMessageType: string | null
  onSubmitMessageContent: string | null
  saveToMetadata: boolean
  isActive: boolean
  submitCount: number
  createdAt: string
  updatedAt: string
}

export interface FormSubmissionApi {
  id: string
  formId: string
  friendId: string | null
  friendName: string | null
  data: Record<string, unknown>
  createdAt: string
}

export const formsApi = {
  list: async (): Promise<FormApi[]> => {
    const res = await fetchApi<ApiResponse<FormApi[]>>('/api/forms')
    return res.data ?? []
  },
  create: async (input: { name: string; description?: string | null; fields: FormField[]; onSubmitTagId?: string | null }): Promise<FormApi> => {
    const res = await fetchApi<ApiResponse<FormApi>>('/api/forms', { method: 'POST', body: JSON.stringify(input) })
    if (!res.data) throw new Error(res.error || 'フォームの作成に失敗しました')
    return res.data
  },
  update: async (id: string, patch: Partial<{ name: string; isActive: boolean }>): Promise<FormApi> => {
    const res = await fetchApi<ApiResponse<FormApi>>(`/api/forms/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) })
    if (!res.data) throw new Error(res.error || 'フォームの更新に失敗しました')
    return res.data
  },
  remove: async (id: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/forms/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },
  submissions: async (id: string): Promise<FormSubmissionApi[]> => {
    const res = await fetchApi<ApiResponse<FormSubmissionApi[]>>(`/api/forms/${encodeURIComponent(id)}/submissions`)
    return res.data ?? []
  },
}

// ── LINE Harness integration (X Harness-style multi-connection) ──

export interface LineConnection {
  id: string
  name: string
  worker_url: string
  api_key_masked: string
  account_id: string | null
  is_default: boolean
  created_at: string
  updated_at: string
}

export interface LineHarnessTrackedLink {
  id: string
  name: string
  originalUrl: string
  trackingUrl: string
  tagId: string | null
  scenarioId: string | null
  isActive: boolean
  clickCount: number
  createdAt: string
  updatedAt: string
}

export interface LineHarnessPool {
  id: string
  slug: string
  name: string
}

export const lineConnectionsApi = {
  list: async (): Promise<LineConnection[]> => {
    const res = await fetchApi<ApiResponse<LineConnection[]>>('/api/line-connections')
    return res.data ?? []
  },
  create: async (input: {
    name: string
    worker_url: string
    api_key: string
    account_id?: string | null
    is_default?: boolean
  }): Promise<LineConnection> => {
    const res = await fetchApi<ApiResponse<LineConnection>>('/api/line-connections', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    if (!res.data) throw new Error('create failed')
    return res.data
  },
  remove: async (id: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/line-connections/${id}`, { method: 'DELETE' })
  },
  setDefault: async (id: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/line-connections/${id}/set-default`, {
      method: 'POST',
    })
  },
  test: async (id: string): Promise<{ success: boolean; error?: string; message?: string }> => {
    try {
      const res = await fetchApi<ApiResponse<{ message: string }>>(
        `/api/line-connections/${id}/test`,
        { method: 'POST' },
      )
      return { success: true, message: res.data?.message }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  },
  listTrackedLinks: async (connectionId: string): Promise<LineHarnessTrackedLink[]> => {
    const res = await fetchApi<ApiResponse<LineHarnessTrackedLink[]>>(
      `/api/line-connections/${connectionId}/tracked-links`,
    )
    return res.data ?? []
  },
  createTrackedLink: async (
    connectionId: string,
    input: { name: string; originalUrl: string },
  ): Promise<LineHarnessTrackedLink> => {
    const res = await fetchApi<ApiResponse<LineHarnessTrackedLink>>(
      `/api/line-connections/${connectionId}/tracked-links`,
      { method: 'POST', body: JSON.stringify(input) },
    )
    if (!res.data) throw new Error('tracked link create failed')
    return res.data
  },
  listTrafficPools: async (connectionId: string): Promise<LineHarnessPool[]> => {
    const res = await fetchApi<ApiResponse<LineHarnessPool[]>>(
      `/api/line-connections/${connectionId}/traffic-pools`,
    )
    return res.data ?? []
  },
}

export const imagesApi = {
  list: async (cursor?: string, limit = 100): Promise<{ items: UploadedImageItem[]; cursor: string | null }> => {
    const qs = new URLSearchParams({ limit: String(limit) })
    if (cursor) qs.set('cursor', cursor)
    const res = await fetchApi<ApiResponse<{ items: UploadedImageItem[]; cursor: string | null }>>(
      `/api/images?${qs.toString()}`,
    )
    if (!res.data) return { items: [], cursor: null }
    return res.data
  },
  /**
   * Exhaustively page through the R2 listing up to `maxPages`. R2 returns
   * keys in lexicographic order, not upload time, so to present a complete
   * gallery we must follow the cursor until it runs out.
   */
  listAll: async (maxPages = 20, pageSize = 200): Promise<UploadedImageItem[]> => {
    const out: UploadedImageItem[] = []
    let cursor: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const res = await imagesApi.list(cursor, pageSize)
      out.push(...res.items)
      if (!res.cursor) break
      cursor = res.cursor
    }
    return out
  },
  upload: async (file: File): Promise<{ key: string; url: string }> => {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
    const mimeMatch = base64.match(/^data:([^;]+);base64,/)
    const mimeType = mimeMatch?.[1] || file.type || 'image/png'
    const payload = base64.split(',')[1] ?? base64
    const res = await fetchApi<ApiResponse<{ key: string; url: string }>>('/api/images', {
      method: 'POST',
      body: JSON.stringify({ data: payload, mimeType, filename: file.name }),
    })
    if (!res.data) throw new Error(res.error || 'upload failed')
    return res.data
  },
  remove: async (key: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/images/${key}`, { method: 'DELETE' })
  },
}

// ── Media Posts (feed_image / carousel / reel / story scheduling) ──

export type MediaPostType = 'feed_image' | 'carousel' | 'reel' | 'story'
export type MediaPostStatus = 'scheduled' | 'processing' | 'published' | 'failed' | 'canceled'

export interface MediaPostMediaItem {
  url: string
  type: 'image' | 'video'
  /** Reel only: public JPEG URL; must remain accessible until publishing completes. */
  coverUrl?: string
  /** Reel only: frame position in milliseconds. Choose this OR coverUrl. */
  thumbOffset?: number
  /** Reel only: trial reel (non-followers first) and how it reaches followers. */
  trialGraduation?: 'MANUAL' | 'SS_PERFORMANCE'
}

export interface MediaPostApi {
  id: string
  accountId: string
  postType: MediaPostType
  media: MediaPostMediaItem[]
  caption: string | null
  status: MediaPostStatus
  scheduledAt: string
  creationId: string | null
  publishedMediaId: string | null
  attemptCount: number
  error: string | null
  createdAt: string
  updatedAt: string
}

export const mediaPostsApi = {
  list: async (status?: MediaPostStatus): Promise<MediaPostApi[]> => {
    const qs = status ? `?status=${status}` : ''
    const res = await fetchApi<ApiResponse<MediaPostApi[]>>(`/api/media-posts${qs}`)
    return res.data ?? []
  },
  create: async (input: {
    postType: MediaPostType
    media: MediaPostMediaItem[]
    caption?: string
    scheduledAt?: string
  }): Promise<MediaPostApi> => {
    const res = await fetchApi<ApiResponse<MediaPostApi>>('/api/media-posts', {
      method: 'POST',
      body: JSON.stringify({
        // 未対応の Worker が通常のリールとして公開しないよう、専用の種類で送る
        post_type: input.postType === 'reel' && input.media.some((item) => item.trialGraduation) ? 'trial_reel' : input.postType,
        media: input.media.map(({ url, type, coverUrl, thumbOffset, trialGraduation }) => ({
          url, type, cover_url: coverUrl, thumb_offset: thumbOffset, trial_graduation: trialGraduation,
        })),
        caption: input.caption,
        scheduled_at: input.scheduledAt,
      }),
    })
    if (!res.data) throw new Error(res.error || '投稿の作成に失敗しました')
    return res.data
  },
  cancel: async (id: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/media-posts/${id}`, { method: 'DELETE' })
  },
  publishNow: async (id: string): Promise<MediaPostApi> => {
    const res = await fetchApi<ApiResponse<MediaPostApi>>(`/api/media-posts/${id}/publish-now`, {
      method: 'POST',
    })
    if (!res.data) throw new Error(res.error || '公開に失敗しました')
    return res.data
  },
  publishingLimit: async (): Promise<{ quotaUsage: number; quotaTotal: number }> => {
    const res = await fetchApi<ApiResponse<{ quotaUsage: number; quotaTotal: number }>>(
      '/api/media-posts/publishing-limit',
    )
    if (!res.data) throw new Error(res.error || '投稿枠の取得に失敗しました')
    return res.data
  },
  /** Binary upload (images AND videos) to /api/images — returns the public URL. */
  uploadMedia: async (file: File, purpose?: 'reel-cover'): Promise<{ url: string; key: string }> => {
    const path = purpose ? `/api/images?purpose=${purpose}` : '/api/images'
    const res = await fetchApi<ApiResponse<{ url: string; key: string }>>(path, {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    })
    if (!res.data) throw new Error(res.error || 'アップロードに失敗しました')
    return res.data
  },
}

/** Shape returned by GET /api/engagement-gates/:id — analytics is guaranteed present. */
export type EngagementGateWithAnalytics = EngagementGate & { analytics: GateAnalytics }

export const engagementGatesApi = {
  list: async (): Promise<EngagementGate[]> => {
    const res = await fetchApi<ApiResponse<EngagementGate[]>>('/api/engagement-gates')
    return res.data ?? []
  },
  postCoverage: async (): Promise<PostCoverage> => {
    const res = await fetchApi<ApiResponse<PostCoverage>>('/api/engagement-gates/post-coverage')
    return res.data ?? {}
  },
  get: async (id: string): Promise<EngagementGateWithAnalytics> => {
    const res = await fetchApi<ApiResponse<EngagementGateWithAnalytics>>(`/api/engagement-gates/${id}`)
    if (!res.data) throw new Error(res.error || 'Failed to fetch engagement gate')
    return res.data
  },
  create: async (data: Partial<EngagementGate>): Promise<EngagementGate> => {
    const res = await fetchApi<ApiResponse<EngagementGate>>('/api/engagement-gates', {
      method: 'POST',
      body: JSON.stringify(data),
    })
    if (!res.data) throw new Error(res.error || 'Failed to create engagement gate')
    return res.data
  },
  update: async (id: string, patch: Partial<EngagementGate>): Promise<EngagementGate> => {
    const res = await fetchApi<ApiResponse<EngagementGate>>(`/api/engagement-gates/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
    if (!res.data) throw new Error(res.error || 'Failed to update engagement gate')
    return res.data
  },
  delete: async (id: string): Promise<void> => {
    await fetchApi<ApiResponse<null>>(`/api/engagement-gates/${id}`, { method: 'DELETE' })
  },
}

// ── Scenario types (aligned with worker's scenarios route) ──

export interface ScenarioApi {
  id: string
  name: string
  description: string | null
  triggerType: string
  triggerTagId: string | null
  isActive: boolean
  createdAt: string
  updatedAt: string
  stepCount?: number
}

export const api = {
  followers: {
    // The worker still serves these at /api/friends
    list: (params?: FollowerListParams, signal?: AbortSignal) => {
      const query: Record<string, string> = {}
      if (params?.offset) query.offset = params.offset
      if (params?.limit) query.limit = params.limit
      if (params?.tagId) query.tagId = params.tagId
      if (params?.search) query.search = params.search
      return fetchApi<ApiResponse<FollowerListResponse>>(
        '/api/friends?' + new URLSearchParams(query),
        { signal },
      )
    },
    get: (id: string) =>
      fetchApi<ApiResponse<FollowerApi>>(`/api/friends/${id}`),
    count: () =>
      fetchApi<
        ApiResponse<{
          count: number
          instagramFollowerCount?: number | null
          instagramFollowerCountUpdatedAt?: string | null
        }>
      >('/api/friends/count'),
    addTag: (followerId: string, tagId: string) =>
      fetchApi<ApiResponse<null>>(`/api/friends/${followerId}/tags`, {
        method: 'POST',
        body: JSON.stringify({ tagId }),
      }),
    removeTag: (followerId: string, tagId: string) =>
      fetchApi<ApiResponse<null>>(`/api/friends/${followerId}/tags/${tagId}`, {
        method: 'DELETE',
      }),
  },
  tags: {
    list: () =>
      fetchApi<ApiResponse<Tag[]>>('/api/tags'),
    create: (data: { name: string; color: string }) =>
      fetchApi<ApiResponse<Tag>>('/api/tags', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/tags/${id}`, { method: 'DELETE' }),
  },
  commentRules: {
    list: () =>
      fetchApi<ApiResponse<CommentRuleApi[]>>('/api/comment-rules'),
    deliveries: () =>
      fetchApi<ApiResponse<CommentRuleDelivery[]>>('/api/comment-rule-deliveries'),
    get: (id: string) =>
      fetchApi<ApiResponse<CommentRule>>(`/api/comment-rules/${id}`),
    create: (data: CommentRuleInput) =>
      fetchApi<ApiResponse<CommentRuleApi>>('/api/comment-rules', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<CommentRuleInput>) =>
      fetchApi<ApiResponse<CommentRuleApi>>(`/api/comment-rules/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/comment-rules/${id}`, { method: 'DELETE' }),
    toggle: (id: string, isActive: boolean) =>
      fetchApi<ApiResponse<CommentRule>>(`/api/comment-rules/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ isActive }),
      }),
  },
  scenarios: {
    list: () =>
      fetchApi<ApiResponse<ScenarioApi[]>>('/api/scenarios'),
    get: (id: string) =>
      fetchApi<ApiResponse<ScenarioApi>>(`/api/scenarios/${id}`),
    create: (data: { name: string; triggerType: string; triggerTagId?: string | null; isActive: boolean }) =>
      fetchApi<ApiResponse<ScenarioApi>>('/api/scenarios', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { isActive?: boolean; name?: string; triggerType?: string }) =>
      fetchApi<ApiResponse<ScenarioApi>>(`/api/scenarios/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/scenarios/${id}`, { method: 'DELETE' }),
  },
  staff: {
    me: () =>
      fetchApi<ApiResponse<{ id: string; name: string; role: string }>>('/api/staff/me'),
    list: () =>
      fetchApi<ApiResponse<StaffMember[]>>('/api/staff'),
  },
}

// ── Cloud login connect (「Instagramでログイン」) ──

export interface CloudConnectStatus {
  available: boolean
  state: 'none' | 'connected' | 'reconnect_required'
  connectUrl: string | null
  account: { id: string; igUserId: string; username: string | null; expiresAt: number | null; syncedAt: number } | null
  reason: string | null
  autoSync: boolean
  blocked: 'appsecret_proof' | null
}

export interface CloudConnectSyncResult {
  result: 'connected' | 'not_connected' | 'unauthorized' | 'rejected' | 'error' | 'not_configured'
  message?: string
  created?: boolean
}

export const cloudConnectApi = {
  status: async (returnUrl: string): Promise<CloudConnectStatus> => {
    const res = await fetchApi<ApiResponse<CloudConnectStatus>>(`/api/cloud-connect/status?return=${encodeURIComponent(returnUrl)}`)
    return res.data as CloudConnectStatus
  },
  /** Never throws for expected outcomes (未接続・拒否など): they come back as `result`. */
  sync: async (explicit = false): Promise<CloudConnectSyncResult> => {
    try {
      const res = await fetchApi<ApiResponse<CloudConnectSyncResult>>('/api/cloud-connect/sync', { method: 'POST', body: JSON.stringify({ explicit }) })
      return res.data as CloudConnectSyncResult
    } catch (err) {
      return { result: 'error', message: err instanceof Error ? err.message.replace(/^API error:? ?\d*:? ?/, '') : '同期に失敗しました' }
    }
  },
}
