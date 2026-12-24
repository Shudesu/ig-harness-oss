import { Hono } from 'hono';
import type { Env } from '../index.js';
import { ADMIN_SSO_MIN_SECRET_LENGTH, verifyAdminSsoToken } from '../lib/admin-sso-token.js';
import { issueAdminSession } from '../lib/admin-session.js';
import { resolveAdminAuthConfig } from '../middleware/admin-auth-config.js';

/**
 * Cloud admin SSO receiver: `GET /admin/sso?token=…[&destination=connect]`.
 *
 * The Harness Cloud mints a one-use, 120 s HMAC token (control plane `src/sso.ts`);
 * this route verifies it, burns its jti, and issues the same HttpOnly session +
 * CSRF cookies that API-key login does. Nothing credential-like is placed in the
 * page or in browser storage: the API key stays server-side, bound to the session
 * by hash (rotating the key ends the session). Every failure is the same 403 page.
 */
export const adminSso = new Hono<Env>();

const DENIED = '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>リンクが無効です</title></head><body style="font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center;"><h1 style="font-size:18px;">リンクの有効期限が切れました</h1><p>お手数ですが、管理ポータル（The Harness Cloud）から「管理画面を開く」をもう一度押してください。</p></body></html>';

adminSso.get('/admin/sso', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  // HEAD must not burn the single-use jti before the real click.
  if (c.req.method !== 'GET') return c.body(null, 200);
  const denied = (reason: string) => { console.error(`[admin-sso] rejected: ${reason}`); return c.html(DENIED, 403); };

  // Neither may a speculative GET (browser prefetch / prerender): refuse it untouched,
  // so the real navigation still finds the token unused.
  const purpose = ['Sec-Purpose', 'Purpose', 'X-Purpose', 'X-Moz'].map((h) => c.req.header(h) ?? '').join(' ');
  if (/prefetch|prerender|preview/i.test(purpose)) return denied('speculative_request');

  const secret = c.env.ADMIN_SSO_SECRET ?? '';
  const token = c.req.query('token') ?? '';
  if (secret.length < ADMIN_SSO_MIN_SECRET_LENGTH || !c.env.API_KEY) return denied('sso_not_configured');
  if (!token || token.length > 4096) return denied('missing_or_oversized_token');
  const result = await verifyAdminSsoToken(secret, token, Math.floor(Date.now() / 1000));
  if (!result.ok) return denied(result.reason);
  // Burn the jti before any later denial: the token travels in the URL (and so may
  // reach request logs), so a validly signed one must not stay redeemable after use.
  try {
    await c.env.DB.prepare("INSERT INTO admin_sso_jti (jti, seen_at) VALUES (?, datetime('now'))").bind(result.payload.jti).run();
  } catch { return denied('replay_or_ledger_unavailable'); }

  // Every denial below must come before the session is issued: a 403 must never leave one behind.
  const config = resolveAdminAuthConfig(c.env, { requestOrigin: new URL(c.req.url).origin });
  if (config.misconfigured) return denied('admin_auth_misconfigured');
  // Bundled admin (ASSETS) is same-origin; a separately hosted admin is the configured origin.
  const base = c.env.ASSETS ? '' : (config.allowedOrigins[0] ?? '');
  if (!c.env.ASSETS && !base) return denied('no_admin_origin');
  c.executionCtx?.waitUntil(c.env.DB.prepare("DELETE FROM admin_sso_jti WHERE seen_at < datetime('now','-1 day')").run().then(() => undefined, () => undefined));

  try { await issueAdminSession(c, { id: 'env-owner', name: 'Owner', role: 'owner' }, c.env.API_KEY); }
  catch { return denied('session_unavailable'); }

  // Allowlisted destination hints only — never a caller-supplied path or URL.
  const path = c.req.query('destination') === 'connect' ? '/settings' : '/';
  return c.redirect(`${base}${path}`, 302);
});
