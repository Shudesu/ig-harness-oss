import { it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { cloudConnect } from '../cloud-connect.js';
import { gateFixture } from '../../test-utils/gate-fixture.js';
import { cloudPullDue, refreshCloudConnectIfDue, loadMarker, type CloudMarker } from '../../lib/cloud-connect.js';
import { openToken } from '../../lib/token-crypto.js';

afterEach(() => vi.unstubAllGlobals());
const KEY = btoa('01234567890123456789012345678901');
const SECRET = 'pcs-secret-value';
const TOKEN = 'IGAA-cloud-token-value';

async function fixture(role: 'owner' | 'admin' = 'owner', extra: Record<string, unknown> = {}) {
  const f = await gateFixture();
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('staff', { id: 'o', name: 'O', role }); await next(); });
  app.route('/', cloudConnect);
  const env: any = { DB: f.db, IG_USER_ID: '111', IG_ACCESS_TOKEN: 'test', IG_APP_SECRET: 's', TOKEN_ENCRYPTION_KEY: KEY, WORKER_URL: 'https://w.example', ADMIN_ORIGIN: 'https://admin.example',
    CLOUD_CONNECT_URL: 'https://cloud.example', CLOUD_CONNECT_TENANT_ID: 'ten_1', PROVIDER_CONNECT_SECRET: SECRET, ...extra };
  return { ...f, env, req: (path: string, method = 'GET') => app.request('https://w.example' + path, { method }, env) };
}
/** Routes Cloud and Graph calls; records them. */
function mockFetch(cloud: () => Response | Promise<Response>, me = { user_id: '222', username: 'shop' }) {
  const m = vi.fn(async (url: any, init?: any) => {
    const u = String(url);
    if (u.startsWith('https://cloud.example/')) return cloud();
    return new Response(JSON.stringify(me));
  });
  vi.stubGlobal('fetch', m);
  return m;
}
const connected = (o: Record<string, unknown> = {}) => () => new Response(JSON.stringify({ connected: true, provider: 'ig', accountLabel: '@shop', accountId: '222', accessToken: TOKEN, expiresAt: Date.now() + 60 * 86400_000, ...o }));

it('pulls with tenant headers and upserts a new account (encrypted, expiry saved, token not leaked)', async () => { const f = await fixture(); try {
  const m = mockFetch(connected());
  const res = await f.req('/api/cloud-connect/sync', 'POST');
  expect(res.status).toBe(201);
  const text = await res.text();
  expect(text).not.toContain(TOKEN);
  const call = m.mock.calls.find((c) => String(c[0]).startsWith('https://cloud.example/'))!;
  expect(String(call[0])).toBe('https://cloud.example/api/tenant/connect/ig');
  expect((call[1] as any).headers['X-Tenant-Id']).toBe('ten_1');
  expect((call[1] as any).headers.Authorization).toBe(`Bearer ${SECRET}`);
  const row: any = f.sqlite.prepare("SELECT * FROM ig_accounts WHERE ig_user_id='222'").get();
  expect(row.access_token).toMatch(/^enc:v1:/);
  expect(await openToken(row.access_token, '222', KEY)).toBe(TOKEN);
  expect(row.token_expires_at).toBeGreaterThan(Date.now() / 1000);
  expect((await loadMarker(f.db))?.state).toBe('connected');
} finally { f.sqlite.close(); } });

it('updates (not duplicates) an existing account and replaces the token', async () => { const f = await fixture(); try {
  mockFetch(connected({ accountId: null }), { user_id: '111', username: 'main' });
  const res = await f.req('/api/cloud-connect/sync', 'POST');
  expect(res.status).toBe(200);
  expect(f.sqlite.prepare('SELECT COUNT(*) n FROM ig_accounts').get()?.n).toBe(1);
  expect(await openToken((f.sqlite.prepare("SELECT access_token t FROM ig_accounts WHERE id='a'").get() as any).t, '111', KEY)).toBe(TOKEN);
} finally { f.sqlite.close(); } });

it('not connected / 401 / network failure', async () => { const f = await fixture(); try {
  mockFetch(() => new Response(JSON.stringify({ connected: false })));
  let r = await f.req('/api/cloud-connect/sync', 'POST');
  expect((await r.json() as any).data.result).toBe('not_connected');
  expect(f.sqlite.prepare('SELECT COUNT(*) n FROM ig_accounts').get()?.n).toBe(1);
  mockFetch(() => new Response('{"error":"unauthorized"}', { status: 401 }));
  r = await f.req('/api/cloud-connect/sync', 'POST');
  expect(r.status).toBe(400);
  expect((await r.json() as any).data.result).toBe('unauthorized');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
  r = await f.req('/api/cloud-connect/sync', 'POST');
  expect(r.status).toBe(502);
} finally { f.sqlite.close(); } });

it('marks reconnect_required when Cloud later reports connected:false or 401, but keeps state on network errors', async () => { const f = await fixture(); try {
  mockFetch(connected());
  await f.req('/api/cloud-connect/sync', 'POST');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
  await f.req('/api/cloud-connect/sync', 'POST');
  expect((await loadMarker(f.db))?.state).toBe('connected');
  mockFetch(() => new Response(JSON.stringify({ connected: false, status: 'refresh_failed' })));
  await f.req('/api/cloud-connect/sync', 'POST');
  expect((await loadMarker(f.db))).toMatchObject({ state: 'reconnect_required', reason: 'refresh_failed' });
  const st: any = await (await f.req('/api/cloud-connect/status')).json();
  expect(st.data.state).toBe('reconnect_required');
} finally { f.sqlite.close(); } });

it('does not save a token Meta rejects', async () => { const f = await fixture(); try {
  vi.stubGlobal('fetch', vi.fn(async (url: any) => String(url).startsWith('https://cloud.example/') ? connected()() : new Response('{"error":{"code":190}}', { status: 401 })));
  const r = await f.req('/api/cloud-connect/sync', 'POST');
  expect(r.status).toBe(400);
  expect(f.sqlite.prepare("SELECT COUNT(*) n FROM ig_accounts WHERE ig_user_id='222'").get()?.n).toBe(0);
} finally { f.sqlite.close(); } });

it('status: dormant without Cloud env; button url with validated return otherwise; owner-only sync', async () => {
  const off = await fixture('owner', { PROVIDER_CONNECT_SECRET: undefined }); try {
    const st: any = await (await off.req('/api/cloud-connect/status')).json();
    expect(st.data).toMatchObject({ available: false, connectUrl: null, autoSync: false });
    const r = await off.req('/api/cloud-connect/sync', 'POST');
    expect(r.status).toBe(503);
  } finally { off.sqlite.close(); }
  const f = await fixture('admin', { IG_OAUTH_START_URL: 'https://cloud.example/api/my/connect/ig/go?tenant=ten_1' }); try {
    const st: any = await (await f.req('/api/cloud-connect/status?return=' + encodeURIComponent('https://evil.example/x'))).json();
    expect(st.data.available).toBe(true);
    expect(st.data.autoSync).toBe(true);
    expect(st.data.connectUrl).toBe('https://cloud.example/api/my/connect/ig/go?tenant=ten_1&return=' + encodeURIComponent('https://admin.example/settings'));
    const ok: any = await (await f.req('/api/cloud-connect/status?return=' + encodeURIComponent('https://admin.example/settings?x=1'))).json();
    expect(ok.data.connectUrl).toContain(encodeURIComponent('https://admin.example/settings') + '');
    expect(JSON.stringify(st)).not.toContain(SECRET);
    expect((await f.req('/api/cloud-connect/sync', 'POST')).status).toBe(403);
  } finally { f.sqlite.close(); }
});

it('re-pull timing: unconnected hourly, connected daily inside 14d, frequent inside 24h', () => {
  const now = 1_000_000_000_000, D = 86_400_000;
  const m = (expiresAt: number | null, syncedAt: number): CloudMarker => ({ state: 'connected', accountId: 'a', igUserId: '1', username: null, expiresAt, syncedAt });
  expect(cloudPullDue(null, now, 0)).toBe(true);
  expect(cloudPullDue(null, now, now - 1000)).toBe(false);
  expect(cloudPullDue(m(now + 40 * D, now - 3 * D), now, 0)).toBe(false);
  expect(cloudPullDue(m(now + 10 * D, now - 2 * 3600_000), now, 0)).toBe(false);
  expect(cloudPullDue(m(now + 10 * D, now - 2 * D), now, 0)).toBe(true);
  expect(cloudPullDue(m(now + 3600_000, now - 3600_000), now, 0)).toBe(true);
  expect(cloudPullDue(m(now + 3600_000, now - 3600_000), now, now - 60_000)).toBe(false);
  expect(cloudPullDue(m(null, now - 2 * D), now, 0)).toBe(true);
});

it('scheduled refresh picks up a Cloud-side connection and a renewed token; no-op when unconfigured or not due', async () => { const f = await fixture(); try {
  const m = mockFetch(connected());
  expect(await refreshCloudConnectIfDue({ ...f.env, CLOUD_CONNECT_URL: undefined })).toBeNull();
  expect((await refreshCloudConnectIfDue(f.env))?.result).toBe('connected');
  const calls = m.mock.calls.length;
  expect(await refreshCloudConnectIfDue(f.env)).toBeNull(); // fresh, not due
  expect(m.mock.calls.length).toBe(calls);
  // simulate near-expiry + Cloud renewal
  const mk: any = await loadMarker(f.db);
  f.sqlite.prepare("UPDATE integration_settings SET value=? WHERE key='cloud_connect:ig'").run(JSON.stringify({ ...mk, expiresAt: Date.now() + 3600_000, syncedAt: Date.now() - 2 * 86400_000 }));
  f.sqlite.prepare("UPDATE integration_settings SET value='0' WHERE key='cloud_connect:ig:last_attempt'").run();
  mockFetch(connected({ accessToken: 'IGAA-renewed-token' }));
  expect((await refreshCloudConnectIfDue(f.env))?.result).toBe('connected');
  const row: any = f.sqlite.prepare("SELECT access_token t, token_expires_at e FROM ig_accounts WHERE ig_user_id='222'").get();
  expect(await openToken(row.t, '222', KEY)).toBe('IGAA-renewed-token');
  expect(row.e).toBeGreaterThan(Date.now() / 1000 + 50 * 86400);
} finally { f.sqlite.close(); } });

it('accountId:null for a different account resolves via /me instead of the old marker id', async () => { const f = await fixture(); try {
  mockFetch(connected(), { user_id: '222', username: 'shop' });
  await f.req('/api/cloud-connect/sync', 'POST');
  mockFetch(connected({ accountId: null, accessToken: 'IGAA-other' }), { user_id: '333', username: 'other' });
  const r = await f.req('/api/cloud-connect/sync', 'POST');
  expect(r.status).toBe(201);
  expect(f.sqlite.prepare("SELECT COUNT(*) n FROM ig_accounts WHERE ig_user_id='333'").get()?.n).toBe(1);
  expect((await loadMarker(f.db))?.igUserId).toBe('333');
} finally { f.sqlite.close(); } });

it('runs webhook subscription + check on first switch of an existing manual account, not on routine re-pulls', async () => { const f = await fixture(); try {
  const calls: string[] = [];
  const m = vi.fn(async (url: any, init?: any) => {
    const u = String(url); calls.push(`${init?.method ?? 'GET'} ${u.split('?')[0]}`);
    if (u.startsWith('https://cloud.example/')) return connected({ accountId: '111' })();
    return new Response(JSON.stringify({ user_id: '111', username: 'main', data: [] }));
  });
  vi.stubGlobal('fetch', m);
  await f.req('/api/cloud-connect/sync', 'POST');
  expect(calls.some((c) => c.startsWith('POST') && c.includes('subscribed_apps'))).toBe(true);
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => { calls.push(`${init?.method ?? 'GET'} ${String(url).split('?')[0]}`); return String(url).startsWith('https://cloud.example/') ? connected({ accountId: '111', accessToken: 'IGAA-new' })() : new Response(JSON.stringify({ user_id: '111', username: 'main' })); }));
  await f.req('/api/cloud-connect/sync', 'POST');
  expect(calls.some((c) => c.includes('subscribed_apps'))).toBe(false);
} finally { f.sqlite.close(); } });

it('manual token replacement releases Cloud management; only an explicit reconnect pulls again', async () => { const f = await fixture(); try {
  const { accounts } = await import('../accounts.js');
  mockFetch(connected({ accountId: null }), { user_id: '111', username: 'main' });
  await f.req('/api/cloud-connect/sync', 'POST');
  const app = new Hono<any>(); app.use('*', async (c, n) => { c.set('staff', { id: 'o', name: 'O', role: 'owner' }); await n(); }); app.route('/', accounts);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ user_id: '111', username: 'main' }))));
  const p = await app.request('https://w.example/api/accounts/a', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: 'IGAA-manual' }) }, f.env);
  expect(p.status).toBe(200);
  expect((await loadMarker(f.db))?.state).toBe('released');
  const st: any = await (await f.req('/api/cloud-connect/status')).json();
  expect(st.data).toMatchObject({ state: 'none', autoSync: false });
  const m = mockFetch(connected({ accountId: null }), { user_id: '111', username: 'main' });
  expect(await refreshCloudConnectIfDue(f.env)).toBeNull();
  expect(m).not.toHaveBeenCalled();
  expect((await (await f.req('/api/cloud-connect/sync', 'POST')).json() as any).data.result).toBe('not_connected');
  expect(m).not.toHaveBeenCalled();
  const res = await (await import('../../lib/cloud-connect.js')).syncCloudConnect(f.env, { explicit: true });
  expect(res.result).toBe('connected');
  expect((await loadMarker(f.db))?.state).toBe('connected');
} finally { f.sqlite.close(); } });

it('is not offered when appsecret proof is required (Cloud-issued tokens cannot be proofed with the tenant secret)', async () => {
  const f = await fixture('owner', { IG_REQUIRE_APPSECRET_PROOF: 'true' }); try {
    const st: any = await (await f.req('/api/cloud-connect/status')).json();
    expect(st.data).toMatchObject({ available: false, blocked: 'appsecret_proof', connectUrl: null });
    const m = mockFetch(connected());
    const r = await f.req('/api/cloud-connect/sync', 'POST');
    expect(r.status).toBe(503);
    expect(m).not.toHaveBeenCalled();
    expect(await refreshCloudConnectIfDue(f.env)).toBeNull();
  } finally { f.sqlite.close(); }
});
