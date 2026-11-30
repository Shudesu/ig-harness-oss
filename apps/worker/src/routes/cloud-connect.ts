import { Hono } from 'hono';
import { requireRole } from '../middleware/role-guard.js';
import { cloudBlockedReason, cloudStatus, syncCloudConnect } from '../lib/cloud-connect.js';
import { runConnectionCheck } from './accounts.js';
import type { Env } from '../index.js';

const cloudConnect = new Hono<Env>();

// GET /api/cloud-connect/status?return=<admin url> - never returns a token or secret.
cloudConnect.get('/api/cloud-connect/status', requireRole('owner', 'admin'), async (c) => {
  try { return c.json({ success: true, data: await cloudStatus(c.env, c.req.query('return')) }); }
  catch (err) { console.error('GET /api/cloud-connect/status error:', err instanceof Error ? err.name : 'unknown'); return c.json({ success: false, error: 'Internal server error' }, 500); }
});

// POST /api/cloud-connect/sync - pull from Cloud and save via the account-add path.
cloudConnect.post('/api/cloud-connect/sync', requireRole('owner'), async (c) => {
  try {
    if (cloudBlockedReason(c.env)) return c.json({ success: false, error: 'この環境は App Secret Proof が必須設定のため、Cloud ログイン接続は使えません。トークンの手入力をご利用ください。', data: { result: 'not_configured' } }, 503);
    let explicit = false;
    try { explicit = (await c.req.json<{ explicit?: unknown }>()).explicit === true; } catch { /* no body */ }
    const r = await syncCloudConnect(c.env, { explicit, afterConnect: (a) => runConnectionCheck(c.env, a, true) });
    if (r.result === 'not_configured') return c.json({ success: false, error: 'Cloud ログイン接続はこの環境ではまだ使えません（再デプロイ後に使えます）。トークンの手入力をご利用ください。', data: { result: r.result } }, 503);
    if (r.result === 'connected') return c.json({ success: true, data: r }, r.created ? 201 : 200);
    // not_connected is a normal state, not a server failure.
    return c.json({ success: r.result === 'not_connected', ...(r.result === 'not_connected' ? {} : { error: r.message }), data: r }, r.result === 'not_connected' ? 200 : r.result === 'error' ? 502 : 400);
  } catch (err) {
    console.error('POST /api/cloud-connect/sync error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { cloudConnect };
