/**
 * T-927 (16): MCP/SDK が送る形と worker の API が噛み合うことの回帰テスト。
 * 実マイグレーション済みの SQLite で、シナリオ作成と create_comment_rule の入力を通す。
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { testDatabase } from '../../test-utils/d1.js';
import { scenarios } from '../scenarios.js';
import { commentRules } from '../comment-rules.js';

async function setup() {
  const { db, sqlite } = await testDatabase();
  const now = '2026-01-01T00:00:00Z';
  sqlite.prepare(`INSERT INTO ig_accounts (id, ig_user_id, username, access_token, is_default, is_active, created_at, updated_at) VALUES ('acc1','100','u','tok',1,1,?,?)`).run(now, now);
  const app = new Hono<any>();
  app.route('/', scenarios);
  app.route('/', commentRules);
  const env = { DB: db, IG_USER_ID: '100', IG_ACCESS_TOKEN: 't', IG_APP_SECRET: 's' } as any;
  const call = (path: string, init?: RequestInit) => app.request(path, init, env);
  return { call, sqlite };
}
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// 既知の不具合（未修正）: packages/db/schema.sql の scenarios / scenario_steps が
// コード（description, trigger_tag_id, line_account_id, 文字列 id, trigger_type/message_type の CHECK）と
// 食い違っており、POST /api/scenarios は常に 500。テーブル再構築マイグレーションが必要なため
// このPRでは直さず it.fails で固定（直ったらこのテストが失敗して知らせる）。
describe('POST /api/scenarios (MCP create_scenario の入力)', () => {
  it.fails.each(['friend_add', 'tag_added', 'manual'])('triggerType=%s で 201 になる', async (triggerType) => {
    const { call } = await setup();
    const res = await call('/api/scenarios', json({ name: 't', triggerType, triggerTagId: triggerType === 'tag_added' ? 'x' : undefined }));
    expect(res.status, await res.clone().text()).toBe(201);
    const created = (await res.json()) as any;
    const step = await call(`/api/scenarios/${created.data.id}/steps`, json({ stepOrder: 1, delayMinutes: 0, messageType: 'text', messageContent: 'hi' }));
    expect(step.status, await step.clone().text()).toBe(201);
    const got = await call(`/api/scenarios/${created.data.id}`);
    expect(((await got.json()) as any).data.steps).toHaveLength(1);
  });
});

describe('POST /api/comment-rules (MCP create_comment_rule の入力)', () => {
  it('MCP/SDK 形式（action / actionValue / keywords / postId）を受け付ける', async () => {
    const { call } = await setup();
    const res = await call('/api/comment-rules', json({
      name: 'r', postId: '999', triggerType: 'keyword', keywords: ['欲しい', 'info'],
      action: 'send_dm', actionValue: 'DMです', replyComment: '送りました', isActive: true,
    }));
    expect(res.status, await res.clone().text()).toBe(201);
    const data = ((await res.json()) as any).data;
    expect(data.mediaId).toBe('999');
    expect(data.responseBody).toMatchObject({ text: 'DMです' });
  });

  it('キーワード複数は regex、isActive:false は無効で保存される', async () => {
    const { call } = await setup();
    const res = await call('/api/comment-rules', json({ name: 'r', triggerType: 'keyword', keywords: ['a.b', 'c'], action: 'send_dm', actionValue: 'x', isActive: false }));
    expect(res.status).toBe(201);
    const data = ((await res.json()) as any).data;
    expect(data).toMatchObject({ matchType: 'regex', keyword: 'a\\.b|c', isActive: false });
  });
  it('any_comment と、非対応 action の明確なエラー', async () => {
    const { call } = await setup();
    const ok = await call('/api/comment-rules', json({ name: 'r', triggerType: 'any_comment', action: 'send_dm', actionValue: 'x' }));
    expect(((await ok.json()) as any).data.matchType).toBe('any_comment');
    const bad = await call('/api/comment-rules', json({ name: 'r', action: 'add_tag', actionValue: '1' }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toMatch(/send_dm/);
  });
  it('従来形式（responseType / responseBody）はそのまま通る', async () => {
    const { call } = await setup();
    const res = await call('/api/comment-rules', json({ name: 'r', keyword: 'k', responseType: 'text', responseBody: { text: 'x' } }));
    expect(res.status).toBe(201);
  });
});
