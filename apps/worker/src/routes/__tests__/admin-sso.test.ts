import { afterEach, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../../index.js';
import { authMiddleware } from '../../middleware/auth.js';
import { adminAuth } from '../admin-auth.js';
import { adminSso } from '../admin-sso.js';
import { signAdminSsoToken } from '../../lib/admin-sso-token.js';
import { testDatabase } from '../../test-utils/d1.js';

const open: Array<{ close(): void }> = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });
const SECRET = 's'.repeat(40);
const now = () => Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({ aud: 'admin-sso', iat: now(), exp: now() + 120, jti: crypto.randomUUID(), sub: 'owner@example.com', ...over }) as any;

async function fixture(envOver: Record<string, unknown> = {}) {
  const { db, sqlite } = await testDatabase(); open.push(sqlite);
  const env: any = { DB: db, API_KEY: 'owner-secret-test', ADMIN_SSO_SECRET: SECRET, IG_USER_ID: '', IG_APP_SECRET: 'x', WORKER_URL: 'https://tenant.example.com', ADMIN_ORIGIN: 'https://tenant.example.com', ...envOver };
  const app = new Hono<Env>();
  app.use('*', authMiddleware); app.route('/', adminAuth); app.route('/', adminSso);
  app.get('/api/private', c => c.json({ staff: c.get('staff') }));
  const ctx: any = { waitUntil() {}, passThroughOnException() {} };
  const request = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://tenant.example.com${path}`, init), env, ctx);
  const sso = async (token: string, query = '') => request(`/admin/sso?token=${encodeURIComponent(token)}${query}`);
  return { sqlite, env, request, sso };
}
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];

it('exchanges a valid token for HttpOnly session cookies without exposing the API key', async () => {
  const { sso, request, sqlite, env } = await fixture({ ASSETS: {} });
  const r = await sso(await signAdminSsoToken(SECRET, claims()));
  expect(r.status).toBe(302); expect(r.headers.get('Location')).toBe('/');
  expect(r.headers.get('Cache-Control')).toBe('no-store'); expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
  const set = cookiesOf(r);
  expect(set[0]).toMatch(/^ih_admin_session=[a-f0-9]{64}; .*HttpOnly/); expect(set[1]).toMatch(/^ih_csrf=/);
  expect(JSON.stringify([...r.headers])).not.toContain(env.API_KEY); expect(await r.text()).not.toContain(env.API_KEY);
  expect(sqlite.prepare('SELECT COUNT(*) n FROM admin_sessions').get()).toMatchObject({ n: 1 });
  const cookie = set.map(s => s.split(';')[0]).join('; ');
  const me = await request('/api/private', { headers: { Cookie: cookie } });
  expect(me.status).toBe(200); expect(await me.json()).toMatchObject({ staff: { id: 'env-owner', role: 'owner' } });
  const sess = await request('/api/auth/session', { headers: { Cookie: cookie } });
  expect((await sess.json() as any).data.csrfToken).toMatch(/^[a-f0-9]{64}$/);
});

it('rejects replay: the second use of one token is denied and issues no cookie', async () => {
  const { sso } = await fixture({ ASSETS: {} });
  const token = await signAdminSsoToken(SECRET, claims());
  expect((await sso(token)).status).toBe(302);
  const again = await sso(token);
  expect(again.status).toBe(403); expect(cookiesOf(again)).toHaveLength(0);
});

it('denies bad signature, wrong audience, expired, long TTL, missing token and unset secret identically', async () => {
  const { sso, sqlite } = await fixture({ ASSETS: {} });
  const cases = [
    await signAdminSsoToken('z'.repeat(40), claims()),
    await signAdminSsoToken(SECRET, claims({ aud: 'other' })),
    await signAdminSsoToken(SECRET, claims({ iat: now() - 400, exp: now() - 100 })),
    await signAdminSsoToken(SECRET, claims({ exp: now() + 900 })),
    'garbage', '',
  ];
  const bodies = new Set<string>();
  for (const t of cases) { const r = await sso(t); expect(r.status).toBe(403); expect(cookiesOf(r)).toHaveLength(0); bodies.add(await r.text()); }
  expect(bodies.size).toBe(1);
  expect(sqlite.prepare('SELECT COUNT(*) n FROM admin_sessions').get()).toMatchObject({ n: 0 });
  const off = await fixture({ ADMIN_SSO_SECRET: undefined, ASSETS: {} });
  expect((await off.sso(await signAdminSsoToken(SECRET, claims()))).status).toBe(403);
  const short = await fixture({ ADMIN_SSO_SECRET: 'short', ASSETS: {} });
  expect((await short.sso(await signAdminSsoToken('short', claims()))).status).toBe(403);
});

it('does not burn the token on HEAD', async () => {
  const { sso, request } = await fixture({ ASSETS: {} });
  const token = await signAdminSsoToken(SECRET, claims());
  expect((await request(`/admin/sso?token=${encodeURIComponent(token)}`, { method: 'HEAD' })).status).toBe(200);
  expect((await sso(token)).status).toBe(302);
});

it('refuses speculative GETs without burning the token or issuing cookies', async () => {
  const { sso, request, sqlite } = await fixture({ ASSETS: {} });
  const token = await signAdminSsoToken(SECRET, claims());
  const url = `/admin/sso?token=${encodeURIComponent(token)}`;
  const speculative: Array<[string, string]> = [['Sec-Purpose', 'prefetch;prerender'], ['Purpose', 'prefetch'], ['X-Purpose', 'preview'], ['X-Moz', 'prefetch']];
  for (const header of speculative) {
    const r = await request(url, { headers: [header] });
    expect(r.status).toBe(403); expect(cookiesOf(r)).toHaveLength(0);
  }
  expect(sqlite.prepare('SELECT COUNT(*) n FROM admin_sso_jti').get()).toMatchObject({ n: 0 });
  expect((await sso(token)).status).toBe(302);
});

it('only honours allowlisted destinations and never an arbitrary redirect target', async () => {
  const { sso } = await fixture({ ASSETS: {} });
  expect((await sso(await signAdminSsoToken(SECRET, claims()), '&destination=connect')).headers.get('Location')).toBe('/settings');
  expect((await sso(await signAdminSsoToken(SECRET, claims()), '&destination=https://evil.example')).headers.get('Location')).toBe('/');
  expect((await sso(await signAdminSsoToken(SECRET, claims()), '&redirect=https://evil.example')).headers.get('Location')).toBe('/');
  for (const inherited of ['constructor', '__proto__', 'toString'])
    expect((await sso(await signAdminSsoToken(SECRET, claims()), `&destination=${inherited}`)).headers.get('Location')).toBe('/');
});

it('redirects to the configured admin origin when the admin is hosted separately', async () => {
  const { sso } = await fixture({ ADMIN_ORIGIN: 'https://admin.example.com', WORKER_URL: 'https://api.example.com' });
  const r = await sso(await signAdminSsoToken(SECRET, claims()), '&destination=connect');
  expect(r.status).toBe(302); expect(r.headers.get('Location')).toBe('https://admin.example.com/settings');
});

it('denies when no admin origin can be resolved, and when the API key is rotated the session dies', async () => {
  const none = await fixture({ ADMIN_ORIGIN: undefined });
  const token = await signAdminSsoToken(SECRET, claims());
  const refused = await none.sso(token);
  expect(refused.status).toBe(403); expect(cookiesOf(refused)).toHaveLength(0);
  expect(none.sqlite.prepare('SELECT COUNT(*) n FROM admin_sessions').get()).toMatchObject({ n: 0 });
  // The token is spent anyway: fixing the configuration does not revive it.
  none.env.ADMIN_ORIGIN = 'https://tenant.example.com';
  expect((await none.sso(token)).status).toBe(403);
  const { sso, request, env } = await fixture({ ASSETS: {} });
  const cookie = cookiesOf(await sso(await signAdminSsoToken(SECRET, claims()))).map(s => s.split(';')[0]).join('; ');
  env.API_KEY = 'rotated-key';
  expect((await request('/api/private', { headers: { Cookie: cookie } })).status).toBe(401);
});
