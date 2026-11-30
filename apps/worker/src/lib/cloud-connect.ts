// Cloud login connect (T-727): "Instagramでログイン" via the Cloud central OAuth app.
// Cloud exchanges/renews the token; this tenant only PULLS it (server to server)
// and saves it through the same path as a hand-pasted token (validate -> seal -> upsert).
import { InstagramApiError, InstagramTransportError } from '@ig-harness/ig-sdk';
import { createIgAccount, getIgAccountByIgUserId, getIgAccountById, updateIgAccount, updateIgAccountToken, type IgAccount } from '@ig-harness/db';
import { validateIgAccount } from './validate-ig-account.js';
import { sealToken, openToken } from './token-crypto.js';
import { ensureDefaultAccount } from './accounts.js';
import { recordTokenValidity } from './health.js';
import { normalizeAccessToken, normalizeIgUserId, igUserIdProblem, tokenValidationMessage, translateValidationError, META_UNREACHABLE_MESSAGE } from './account-input.js';
import { normalizeOrigin, parseAllowedOrigins, isLoopbackOrigin, stripTrailingSlash } from '../middleware/admin-auth-config.js';
import type { Env } from '../index.js';

type E = Env['Bindings'];
export const MARKER_KEY = 'cloud_connect:ig';
const ATTEMPT_KEY = 'cloud_connect:ig:last_attempt';
const DAY = 86_400_000;

export interface CloudMarker {
  /** released = the owner replaced the token by hand; no automatic pull until an explicit reconnect. */
  state: 'connected' | 'reconnect_required' | 'released';
  accountId: string;
  igUserId: string;
  username: string | null;
  /** epoch ms (Cloud's value), null = unknown */
  expiresAt: number | null;
  syncedAt: number;
  reason?: string;
}

export type PullResult =
  | { kind: 'connected'; accountId: string | null; accountLabel: string | null; accessToken: string; expiresAt: number | null }
  | { kind: 'not_connected'; status: string | null }
  | { kind: 'unauthorized' }
  | { kind: 'error'; message: string };

export type SyncResult =
  | { result: 'not_configured' }
  | { result: 'connected'; created: boolean; account: { id: string; igUserId: string; username: string | null; expiresAt: number | null } }
  | { result: 'not_connected' | 'unauthorized' | 'rejected' | 'error'; message: string };

/** The central Cloud app issues the token; the tenant's own app secret cannot sign proofs for it. */
export function cloudBlockedReason(env: E): 'appsecret_proof' | null {
  return env.IG_REQUIRE_APPSECRET_PROOF === 'true' ? 'appsecret_proof' : null;
}

export function cloudConfigured(env: E): boolean {
  return !cloudBlockedReason(env) && Boolean(env.CLOUD_CONNECT_URL && env.CLOUD_CONNECT_TENANT_ID && env.PROVIDER_CONNECT_SECRET && normalizeOrigin(env.CLOUD_CONNECT_URL));
}

async function getSetting(db: D1Database, key: string): Promise<string | null> {
  return (await db.prepare('SELECT value FROM integration_settings WHERE key=?').bind(key).first<{ value: string }>())?.value ?? null;
}
async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare('INSERT INTO integration_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key, value).run();
}

export async function loadMarker(db: D1Database): Promise<CloudMarker | null> {
  try {
    const raw = await getSetting(db, MARKER_KEY);
    const m = raw ? JSON.parse(raw) as CloudMarker : null;
    return m && typeof m.accountId === 'string' ? m : null;
  } catch { return null; }
}
const saveMarker = (db: D1Database, m: CloudMarker) => setSetting(db, MARKER_KEY, JSON.stringify(m));

export async function isCloudManagedAccount(db: D1Database, accountId: string): Promise<boolean> {
  const m = await loadMarker(db);
  return m?.accountId === accountId && m.state !== 'released';
}

/** Manual token replacement hands the credential back to the owner (no automatic pull-back). */
export async function releaseCloudManagement(db: D1Database, accountId: string): Promise<void> {
  const m = await loadMarker(db);
  if (m && m.accountId === accountId && m.state !== 'released') await saveMarker(db, { ...m, state: 'released', reason: 'manual_token' });
}

/** Server-to-server pull. The token is never logged. */
export async function pullCloudConnect(env: E): Promise<PullResult> {
  let res: Response;
  try {
    res = await fetch(`${stripTrailingSlash(env.CLOUD_CONNECT_URL!)}/api/tenant/connect/ig`, {
      headers: { 'X-Tenant-Id': env.CLOUD_CONNECT_TENANT_ID!, Authorization: `Bearer ${env.PROVIDER_CONNECT_SECRET!}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch { return { kind: 'error', message: 'Cloud に接続できませんでした。少し待ってからもう一度お試しください。' }; }
  if (res.status === 401) return { kind: 'unauthorized' };
  if (!res.ok) return { kind: 'error', message: `Cloud が応答しませんでした（HTTP ${res.status}）。` };
  let body: any;
  try { body = await res.json(); } catch { return { kind: 'error', message: 'Cloud の応答を読み取れませんでした。' }; }
  if (!body || body.connected !== true) return { kind: 'not_connected', status: typeof body?.status === 'string' ? body.status : null };
  const token = normalizeAccessToken(body.accessToken);
  if (typeof token !== 'string' || !token) return { kind: 'error', message: 'Cloud からトークンを受け取れませんでした。' };
  const id = typeof body.accountId === 'string' || typeof body.accountId === 'number' ? normalizeIgUserId(String(body.accountId)) : undefined;
  return {
    kind: 'connected', accessToken: token,
    accountId: typeof id === "string" && id && !igUserIdProblem(id) ? id : null,
    accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel : null,
    expiresAt: typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) && body.expiresAt > 0 ? body.expiresAt : null,
  };
}

async function markReconnect(db: D1Database, reason: string): Promise<void> {
  const m = await loadMarker(db);
  if (m && m.state !== 'released') await saveMarker(db, { ...m, state: 'reconnect_required', reason });
}

/** Pull from Cloud and save through the manual-add path. Idempotent (upsert by igUserId). */
export async function syncCloudConnect(env: E, opts: { explicit?: boolean; afterConnect?: (account: IgAccount) => Promise<unknown> } = {}): Promise<SyncResult> {
  if (!cloudConfigured(env)) return { result: 'not_configured' };
  const db = env.DB;
  // After a manual token replacement only an explicit reconnect (button / return) may pull again.
  if ((await loadMarker(db))?.state === 'released' && !opts.explicit) return { result: 'not_connected', message: '手入力のトークンを使用中です。Cloud から接続し直すには「Instagramでログイン」を押してください。' };
  await setSetting(db, ATTEMPT_KEY, String(Date.now())).catch(() => {});
  const pulled = await pullCloudConnect(env);
  if (pulled.kind === 'error') return { result: 'error', message: pulled.message };
  if (pulled.kind === 'unauthorized') {
    await markReconnect(db, 'unauthorized');
    return { result: 'unauthorized', message: 'Cloud との接続情報が正しくありません。再接続するか、Cloud の管理画面で設定を確認してください。' };
  }
  if (pulled.kind === 'not_connected') {
    await markReconnect(db, pulled.status ?? 'not_connected');
    return { result: 'not_connected', message: pulled.status ? 'Instagram の接続が切れています。もう一度「Instagramでログイン」から再接続してください。' : 'Instagram はまだ接続されていません。「Instagramでログイン」から接続してください。' };
  }

  const marker = await loadMarker(db);
  // Only the id Cloud states is trusted as identity; a previous marker never constrains a new token.
  const expectedId = pulled.accountId ?? undefined;
  // The stored marker is used only for the "same token as last time" shortcut.
  const shortcutId = expectedId ?? (marker?.state === 'connected' ? marker.igUserId : undefined);
  let existing = shortcutId ? await getIgAccountByIgUserId(db, shortcutId) : null;
  if (existing && marker?.accountId === existing.id && marker.state !== 'released') {
    let same = false;
    try { same = (await openToken(existing.access_token, existing.ig_user_id, env.TOKEN_ENCRYPTION_KEY)) === pulled.accessToken; } catch { same = false; }
    if (same) {
      if (pulled.expiresAt) await db.prepare('UPDATE ig_accounts SET token_expires_at=? WHERE id=?').bind(Math.floor(pulled.expiresAt / 1000), existing.id).run();
      await saveMarker(db, { ...marker, state: 'connected', expiresAt: pulled.expiresAt, syncedAt: Date.now(), reason: undefined });
      return { result: 'connected', created: false, account: { id: existing.id, igUserId: existing.ig_user_id, username: existing.username, expiresAt: pulled.expiresAt } };
    }
  }

  let profile;
  try { profile = await validateIgAccount(env, pulled.accessToken, expectedId, undefined, { connectionType: 'instagram_login' }); }
  catch (error) {
    if (error instanceof InstagramTransportError) return { result: 'error', message: META_UNREACHABLE_MESSAGE };
    if (error instanceof InstagramApiError) {
      await markReconnect(db, 'rejected');
      return { result: 'rejected', message: tokenValidationMessage(error.code, error.status, 'instagram_login') };
    }
    return { result: 'rejected', message: translateValidationError((error as Error).message) };
  }

  await ensureDefaultAccount(env, db);
  existing = await getIgAccountByIgUserId(db, profile.user_id);
  // First time this account becomes Cloud-managed: the central app's webhook subscription is new.
  const firstSwitch = !existing || !marker || marker.accountId !== existing.id || marker.state === 'released';
  const sealed = await sealToken(profile.access_token, profile.user_id, env.TOKEN_ENCRYPTION_KEY);
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = pulled.expiresAt ? Math.floor(pulled.expiresAt / 1000) : null;
  let account: IgAccount; let created = false;
  if (existing) {
    await updateIgAccount(db, existing.id, { username: profile.username, accessToken: sealed, connectionType: profile.connection_type, pageId: profile.page_id });
    if (expSec) await updateIgAccountToken(db, existing.id, sealed, expSec, nowSec);
    account = (await getIgAccountById(db, existing.id))!;
    await db.prepare('DELETE FROM integration_settings WHERE key IN (?,?,?)').bind(`health:graph_backoff_until:${existing.id}`, `health:token_refresh_attempt:${existing.id}`, `health:token_debug:${existing.id}`).run();
  } else {
    account = await createIgAccount(db, { igUserId: profile.user_id, username: profile.username, accessToken: sealed, tokenExpiresAt: expSec, tokenRefreshedAt: expSec ? nowSec : null, connectionType: profile.connection_type, pageId: profile.page_id });
    created = true;
  }
  await recordTokenValidity(db, account.id, true).catch(() => {});
  await saveMarker(db, { state: 'connected', accountId: account.id, igUserId: account.ig_user_id, username: account.username, expiresAt: pulled.expiresAt, syncedAt: Date.now() });
  if (firstSwitch && opts.afterConnect) await opts.afterConnect(account).catch(() => {});
  return { result: 'connected', created, account: { id: account.id, igUserId: account.ig_user_id, username: account.username, expiresAt: pulled.expiresAt } };
}

/**
 * Re-pull policy. Unconnected / reconnect-needed: look for a Cloud-side connection.
 * Connected: IG tokens are renewed by Cloud once <=14 days remain, so re-pull daily from
 * then on, and every 15 min within the final 24 h (or after expiry) until it succeeds.
 */
export function cloudPullDue(marker: CloudMarker | null, now: number, lastAttempt: number): boolean {
  if (!marker || marker.state !== 'connected') return now - lastAttempt >= 60 * 60_000;
  if (now - lastAttempt < 15 * 60_000) return false;
  const age = now - marker.syncedAt;
  if (marker.expiresAt === null) return age >= DAY;
  if (marker.expiresAt - now <= DAY) return true;
  return marker.expiresAt - now <= 14 * DAY && age >= DAY;
}

export async function refreshCloudConnectIfDue(env: E): Promise<SyncResult | null> {
  if (!cloudConfigured(env)) return null;
  const marker = await loadMarker(env.DB);
  if (marker?.state === 'released') return null;
  const last = Number(await getSetting(env.DB, ATTEMPT_KEY).catch(() => null)) || 0;
  if (!cloudPullDue(marker, Date.now(), last)) return null;
  const { runConnectionCheck } = await import('../routes/accounts.js');
  return syncCloudConnect(env, { afterConnect: (a) => runConnectionCheck(env, a, true) });
}

export interface CloudStatus {
  available: boolean;
  state: 'none' | 'connected' | 'reconnect_required';
  connectUrl: string | null;
  account: { id: string; igUserId: string; username: string | null; expiresAt: number | null; syncedAt: number } | null;
  reason: string | null;
  /** The admin UI should call sync once on load. */
  autoSync: boolean;
  /** Set when Cloud login cannot be offered on this tenant (manual entry only). */
  blocked: 'appsecret_proof' | null;
}

/** Return URL must be an allowed admin origin (or this worker's); anything else falls back to a configured one. */
export function resolveReturnUrl(env: E, requested: string | undefined | null): string | null {
  const allowed = new Set([...parseAllowedOrigins(env), normalizeOrigin(env.WORKER_URL)].filter((o): o is string => Boolean(o)));
  if (requested) {
    try {
      const u = new URL(requested);
      const origin = normalizeOrigin(u.origin);
      if (origin && allowed.has(origin) && (u.protocol === 'https:' || isLoopbackOrigin(origin))) { u.hash = ''; u.search = ''; return u.toString(); }
    } catch { /* fall through */ }
  }
  const first = parseAllowedOrigins(env)[0] ?? normalizeOrigin(env.WORKER_URL);
  return first ? `${first}/settings` : null;
}

export async function cloudStatus(env: E, requestedReturn?: string | null): Promise<CloudStatus> {
  const blocked = cloudBlockedReason(env);
  if (!cloudConfigured(env)) return { available: false, state: 'none', connectUrl: null, account: null, reason: null, autoSync: false, blocked };
  const marker = await loadMarker(env.DB);
  const ret = resolveReturnUrl(env, requestedReturn);
  let base = env.IG_OAUTH_START_URL;
  if (!base || !normalizeOrigin(base)) base = `${stripTrailingSlash(env.CLOUD_CONNECT_URL!)}/api/my/connect/ig/go?tenant=${encodeURIComponent(env.CLOUD_CONNECT_TENANT_ID!)}`;
  const connectUrl = ret ? `${base}${base.includes('?') ? '&' : '?'}return=${encodeURIComponent(ret)}` : null;
  const last = Number(await getSetting(env.DB, ATTEMPT_KEY).catch(() => null)) || 0;
  const state = !marker || marker.state === 'released' ? 'none' : marker.state;
  return {
    available: true, blocked: null, state, connectUrl, reason: marker?.reason ?? null,
    account: marker && marker.state !== 'released' ? { id: marker.accountId, igUserId: marker.igUserId, username: marker.username, expiresAt: marker.expiresAt, syncedAt: marker.syncedAt } : null,
    // Opening the admin page with Cloud configured but nothing connected (or renewal due) pulls once.
    autoSync: marker?.state === 'released' ? false : !marker || (marker.state === 'connected' && cloudPullDue(marker, Date.now(), last)) || (marker.state === 'reconnect_required' && Date.now() - last >= 60_000),
  };
}
