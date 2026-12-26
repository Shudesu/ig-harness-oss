import { readAppSecret, sealCredential } from '../lib/credential-crypto.js';
import { recordTokenValidity } from '../lib/health.js';
import { InstagramApiError, InstagramTransportError, detectTokenConnectionType } from '@ig-harness/ig-sdk';
import { validateIgAccount, resolveConnectionType } from '../lib/validate-ig-account.js';
import { sealToken } from '../lib/token-crypto.js';
import { Hono } from 'hono';
import {
  listIgAccounts,
  getIgAccountById,
  getIgAccountByIgUserId,
  createIgAccount,
  updateIgAccount,
  accountConnectionType,
} from '@ig-harness/db';
import type { IgAccount } from '@ig-harness/db';
import { requireRole } from '../middleware/role-guard.js';
import { ensureDefaultAccount, getAccountClient } from '../lib/accounts.js';
import { checkAccountConnection, loadConnectionReport, saveConnectionReport, type ConnectionReport } from '../lib/account-connection.js';
import { releaseCloudManagement } from '../lib/cloud-connect.js';
import { loadTokenDebug } from '../lib/token-debug.js';
import { checkAppWebhook, fixAppWebhook } from '../lib/app-webhook.js';
import { recordDeliveryFailure } from '../lib/delivery-failures.js';
import { normalizeAccessToken, normalizeIgUserId, normalizeAppSecret, normalizeVerifyToken, igUserIdProblem, tokenValidationMessage, translateValidationError, TOKEN_REQUIRED_MESSAGE, TOKEN_TOO_LONG_MESSAGE, META_UNREACHABLE_MESSAGE } from '../lib/account-input.js';

import type { Env } from '../index.js';

const accounts = new Hono<Env>();

/** Mask an access token down to `****` + last 4 chars — never echo full tokens. */
function maskToken(token: string): string {
  return `****${token.slice(-4)}`;
}

/** Convert a D1 snake_case IgAccount row to the API camelCase shape. */
function serializeAccount(row: IgAccount) {
  return {
    id: row.id,
    igUserId: row.ig_user_id,
    username: row.username,
    accessToken: maskToken(row.access_token),
    tokenExpiresAt: row.token_expires_at,
    hasAppSecret: Boolean(row.app_secret),
    hasVerifyToken: Boolean(row.verify_token),
    isActive: Boolean(row.is_active),
    isDefault: Boolean(row.is_default),
    connectionType: accountConnectionType(row),
    pageId: row.page_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Run the webhook-subscription + permission check and persist it. Never
 * throws: a failed check must not undo an account that was saved.
 */
/** Meta can take 22-28 s on slow accounts; the SDK default (8 s) made those show as errors. 30 s is the SDK maximum. A timeout is not retried (it would only double the wait); quick transient errors still are. */
export const CONNECTION_CHECK_TIMEOUT_MS = 30_000;

export async function runConnectionCheck(env: Env['Bindings'], account: IgAccount, subscribe: boolean): Promise<ConnectionReport | null> {
  try {
    const client = await getAccountClient(env, env.DB, account, { forHealthProbe: true, skipTokenRefresh: true, timeoutMs: CONNECTION_CHECK_TIMEOUT_MS, retryTimeouts: false });
    const report = await checkAccountConnection(client, { subscribe });
    await saveConnectionReport(env.DB, account.id, report);
    if (!report.ok) {
      const problems = [
        report.inconclusive ? '一部は Meta の応答待ちで確認できませんでした（失敗とは限りません）' : null,
        report.profile.state !== 'ok' ? `プロフィール: ${report.profile.message ?? report.profile.state}` : null,
        report.webhook.state !== 'ok' ? `Webhook購読: ${report.webhook.message ?? report.webhook.state}` : null,
        report.permissions.messages.state !== 'ok' ? `DM権限: ${report.permissions.messages.message ?? report.permissions.messages.state}` : null,
        ['missing', 'error'].includes(report.permissions.comments.state) ? `コメント権限: ${report.permissions.comments.message ?? report.permissions.comments.state}` : null,
      ].filter(Boolean).join(' / ');
      await recordDeliveryFailure(env.DB, { accountId: account.id, source: 'account_setup', stage: subscribe ? 'subscribe_and_check' : 'check', detail: { message: problems } });
    }
    return report;
  } catch (error) {
    await recordDeliveryFailure(env.DB, { accountId: account.id, source: 'account_setup', stage: 'check', error });
    return null;
  }
}

// GET /api/accounts - list all IG accounts (tokens masked)
accounts.get('/api/accounts', requireRole('owner', 'admin'), async (c) => {
  try {
    await ensureDefaultAccount(c.env, c.env.DB);
    const items = await listIgAccounts(c.env.DB);
    const data = await Promise.all(items.map(async (row) => ({ ...serializeAccount(row), connection: await loadConnectionReport(c.env.DB, row.id), tokenDebug: await loadTokenDebug(c.env.DB, row.id) })));
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/accounts error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/accounts - register an additional IG account
accounts.post('/api/accounts', requireRole('owner'), async (c) => {
  try {
    const body = await c.req.json<{
      igUserId?: string;
      username?: string | null;
      accessToken?: string;
      appSecret?: string | null;
      verifyToken?: string | null;
      /** Default true: POST /{ig-user-id}/subscribed_apps right after saving. */
      subscribeWebhooks?: boolean;
      connectionType?: string;
    }>();

    if (body.subscribeWebhooks !== undefined && typeof body.subscribeWebhooks !== 'boolean') return c.json({ success: false, error: 'subscribeWebhooks must be a boolean' }, 400);
    body.accessToken = normalizeAccessToken(body.accessToken) as string | undefined;
    body.igUserId = normalizeIgUserId(body.igUserId) as string | undefined;
    body.appSecret = normalizeAppSecret(body.appSecret) as string | null | undefined;
    body.verifyToken = normalizeVerifyToken(body.verifyToken) as string | null | undefined;
    if (typeof body.accessToken !== 'string' || !body.accessToken) return c.json({ success: false, error: TOKEN_REQUIRED_MESSAGE }, 400);
    if (body.accessToken.length > 8192) return c.json({ success: false, error: TOKEN_TOO_LONG_MESSAGE }, 400);
    const idProblem = igUserIdProblem(body.igUserId);
    if (idProblem) return c.json({ success: false, error: idProblem }, 400);

    let connectionType;
    try { connectionType=resolveConnectionType(body.accessToken,body.connectionType); }
    catch (error) { return c.json({ success:false,error:(error as Error).message },400); }
    let profile;
    try { profile=await validateIgAccount(c.env,body.accessToken,body.igUserId,body.appSecret,{ connectionType }); }
    catch (error) { return c.json({ success:false,error:error instanceof InstagramApiError ? tokenValidationMessage(error.code, error.status, connectionType) : error instanceof InstagramTransportError ? META_UNREACHABLE_MESSAGE : translateValidationError((error as Error).message) },error instanceof InstagramTransportError?502:400); }
    const igUserId=profile.user_id;
    // Seed the env-based default first so a newly added account can never
    // become the default by being the first ig_accounts row.
    await ensureDefaultAccount(c.env, c.env.DB);

    const existing = await getIgAccountByIgUserId(c.env.DB, igUserId);
    if (existing) {
      return c.json({ success: false, error: 'この Instagram アカウントは既に登録されています（an account with this igUserId already exists）。一覧のトークン更新から差し替えてください。' }, 409);
    }

    const account = await createIgAccount(c.env.DB, {
      igUserId,
      username: profile.username,
      accessToken: await sealToken(profile.access_token, igUserId, c.env.TOKEN_ENCRYPTION_KEY),
      appSecret: body.appSecret ? await sealCredential(body.appSecret, `ig-app-secret:${igUserId}`, c.env) : null,
      verifyToken: body.verifyToken ?? null,
      connectionType: profile.connection_type,
      pageId: profile.page_id,
    });

    await recordTokenValidity(c.env.DB,account.id,true).catch(()=>{});
    const connection = await runConnectionCheck(c.env, account, body.subscribeWebhooks !== false);
    return c.json({ success: true, data: { ...serializeAccount(account), verification: connection ? 'connection_checked' : 'profile_only', connection } }, 201);
  } catch (err) {
    console.error('POST /api/accounts error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PATCH /api/accounts/:id - update account credentials / status
accounts.patch('/api/accounts/:id', requireRole('owner'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{
      username?: string | null;
      accessToken?: string;
      appSecret?: string | null;
      verifyToken?: string | null;
      isActive?: boolean;
      connectionType?: string;
    }>();

    body.appSecret = normalizeAppSecret(body.appSecret) as string | null | undefined;
    body.verifyToken = normalizeVerifyToken(body.verifyToken) as string | null | undefined;

    const existing = await getIgAccountById(c.env.DB, id);
    if (!existing) {
      return c.json({ success: false, error: 'account not found' }, 404);
    }

    if (existing.is_default === 1 && body.isActive === false) {
      return c.json({ success: false, error: 'default account cannot be deactivated' }, 400);
    }

    let verifiedUsername = body.username;
    let connectionType: 'instagram_login' | 'facebook_login' | undefined;
    let verified: Awaited<ReturnType<typeof validateIgAccount>> | undefined;
    if (body.connectionType !== undefined && body.accessToken === undefined) return c.json({ success:false,error:'connectionType can only change together with a new accessToken' },400);
    if (body.accessToken !== undefined) {
      body.accessToken = normalizeAccessToken(body.accessToken) as string;
      if (typeof body.accessToken !== 'string' || !body.accessToken) return c.json({ success:false,error:TOKEN_REQUIRED_MESSAGE },400);
      if (body.accessToken.length > 8192) return c.json({ success:false,error:TOKEN_TOO_LONG_MESSAGE },400);
      // Explicit choice, then the new token's prefix, then the account's current type.
      try { connectionType = body.connectionType !== undefined ? resolveConnectionType(body.accessToken,body.connectionType) : detectTokenConnectionType(body.accessToken) ?? accountConnectionType(existing); }
      catch (error) { return c.json({ success:false,error:(error as Error).message },400); }
      try { verified=await validateIgAccount(c.env,body.accessToken,existing.ig_user_id,body.appSecret ?? await readAppSecret(existing, c.env),{ connectionType }); verifiedUsername=verified.username; }
      catch (error) { return c.json({ success:false,error:error instanceof InstagramApiError ? tokenValidationMessage(error.code, error.status, connectionType, true) : error instanceof InstagramTransportError ? 'Instagram（Meta）に接続できませんでした。少し待ってからもう一度お試しください。既存の資格情報はそのまま保持されています。' : translateValidationError((error as Error).message, true) },error instanceof InstagramTransportError?502:400); }
    }
    const updated = await updateIgAccount(c.env.DB, id, {
      username: verifiedUsername,
      accessToken: verified === undefined ? undefined : await sealToken(verified.access_token, existing.ig_user_id, c.env.TOKEN_ENCRYPTION_KEY),
      appSecret: body.appSecret === undefined ? undefined : body.appSecret ? await sealCredential(body.appSecret, `ig-app-secret:${existing.ig_user_id}`, c.env) : null,
      verifyToken: body.verifyToken,
      isActive: body.isActive,
      ...(verified ? { connectionType: verified.connection_type, pageId: verified.page_id } : {}),
    });

    if (body.accessToken !== undefined) {
      await releaseCloudManagement(c.env.DB, id).catch(()=>{});
      await recordTokenValidity(c.env.DB,id,true).catch(()=>{});
      // B-04: a new token invalidates the stored debug_token inspection.
      await c.env.DB.prepare("DELETE FROM integration_settings WHERE key IN (?,?,?)").bind(`health:graph_backoff_until:${id}`,`health:token_refresh_attempt:${id}`,`health:token_debug:${id}`).run();
    }
    return c.json({ success: true, data: updated ? serializeAccount(updated) : null });
  } catch (err) {
    console.error('PATCH /api/accounts/:id error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/accounts/:id/connection - last stored webhook/permission check
accounts.get('/api/accounts/:id/connection', requireRole('owner', 'admin'), async (c) => {
  const account = await getIgAccountById(c.env.DB, c.req.param('id')!);
  if (!account) return c.json({ success: false, error: 'account not found' }, 404);
  return c.json({ success: true, data: await loadConnectionReport(c.env.DB, account.id) });
});

// GET /api/accounts/:id/app-webhook - B-08: read the app-side webhook
// subscriptions (GET /{app-id}/subscriptions with an app access token).
accounts.get('/api/accounts/:id/app-webhook', requireRole('owner', 'admin'), async (c) => {
  const account = await getIgAccountById(c.env.DB, c.req.param('id')!);
  if (!account) return c.json({ success: false, error: 'account not found' }, 404);
  try {
    const report = await checkAppWebhook(c.env, c.env.DB, account);
    return c.json({ success: true, data: report });
  } catch (error) {
    console.error('GET /api/accounts/:id/app-webhook error:', error instanceof Error ? error.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/accounts/:id/fix-app-webhook - B-09: repair the app-side
// subscription with a freshly generated verify token. Refuses to overwrite a
// foreign callback URL (the owner must fix that in the App Dashboard).
accounts.post('/api/accounts/:id/fix-app-webhook', requireRole('owner'), async (c) => {
  const account = await getIgAccountById(c.env.DB, c.req.param('id')!);
  if (!account) return c.json({ success: false, error: 'account not found' }, 404);
  if (!account.is_active) return c.json({ success: false, error: 'account is deactivated' }, 400);
  try {
    const result = await fixAppWebhook(c.env, c.env.DB, account, {
      updateAccountVerifyToken: async (verifyToken) => { await updateIgAccount(c.env.DB, account.id, { verifyToken }); },
    });
    const status = result.fixed ? 200 : result.refused ? 409 : 502;
    return c.json({ success: result.fixed, data: result }, status);
  } catch (error) {
    console.error('POST /api/accounts/:id/fix-app-webhook error:', error instanceof Error ? error.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/accounts/:id/connection-check - re-run (optionally re-subscribe)
accounts.post('/api/accounts/:id/connection-check', requireRole('owner'), async (c) => {
  const account = await getIgAccountById(c.env.DB, c.req.param('id')!);
  if (!account) return c.json({ success: false, error: 'account not found' }, 404);
  if (!account.is_active) return c.json({ success: false, error: 'account is deactivated' }, 400);
  let body: { subscribe?: unknown } = {};
  try { body = await c.req.json(); } catch { /* empty body = check only */ }
  if (body.subscribe !== undefined && typeof body.subscribe !== 'boolean') return c.json({ success: false, error: 'subscribe must be a boolean' }, 400);
  const report = await runConnectionCheck(c.env, account, body.subscribe === true);
  if (!report) return c.json({ success: false, error: '接続チェックを実行できませんでした（失敗ログを確認してください）' }, 502);
  // T-927 #15: also return the Meta-app-side field subscription (a different
  // thing from the account's subscribed_apps). Additive field; never fails the check.
  const appWebhook = await checkAppWebhook(c.env, c.env.DB, account).catch(() => null);
  return c.json({ success: true, data: { ...report, appWebhook } });
});

// POST /api/accounts/:id/subscribe-webhooks - subscribe the account to this
// app's webhooks (messages, postbacks, referral, comments). Instagram Login
// subscribes the IG user; Unified login subscribes the linked Page when known,
// otherwise the IG user. Registration alone does not subscribe.
accounts.post('/api/accounts/:id/subscribe-webhooks', requireRole('owner'), async (c) => {
  try {
    const existing = await getIgAccountById(c.env.DB, c.req.param('id')!);
    if (!existing) return c.json({ success: false, error: 'account not found' }, 404);
    if (existing.is_active !== 1) return c.json({ success: false, error: 'account is inactive' }, 400);
    const client = await getAccountClient(c.env, c.env.DB, existing);
    const result = await client.subscribeWebhooks();
    return c.json({ success: true, data: { connectionType: accountConnectionType(existing), node: result.node === existing.page_id ? 'page' : 'instagram_user', fields: result.fields } });
  } catch (error) {
    if (error instanceof InstagramApiError) return c.json({ success: false, error: `Webhook subscription failed (code ${error.code ?? error.status}). Check that the app has webhooks configured and the token has the messaging/comment permissions.` }, 400);
    if (error instanceof InstagramTransportError) return c.json({ success: false, error: 'Could not reach Meta; subscription state is unknown.' }, 502);
    console.error('POST /api/accounts/:id/subscribe-webhooks error:', error instanceof Error ? error.name : 'unknown');
    return c.json({ success: false, error: error instanceof Error && error.message.startsWith('Webhook subscription is incomplete') ? error.message : 'Internal server error' }, error instanceof Error && error.message.startsWith('Webhook subscription is incomplete') ? 400 : 500);
  }
});

export { accounts };
