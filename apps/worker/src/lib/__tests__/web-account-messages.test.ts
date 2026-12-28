import { describe, expect, it } from 'vitest';
import { accountActionProblem } from '../../../../web/src/lib/account-form';

describe('accountActionProblem（接続操作の失敗文言）', () => {
  it('Webhook購読の失敗は日本語で、次にやることを1つ出す', () => {
    const msg = accountActionProblem('API error 400: Webhook subscription failed (code 190). Check that the app has webhooks configured and the token has the messaging/comment permissions.');
    expect(msg).toContain('「トークン更新」');
    expect(msg).not.toMatch(/Webhook subscription failed/);
  });
  it('コードが違うときはMetaアプリのWebhook設定へ誘導する', () => {
    expect(accountActionProblem('Webhook subscription failed (code 100).')).toContain('Metaアプリ');
  });
  it('権限不足のときは、権限を付けたトークンの作り直しへ誘導する', () => {
    for (const code of [3, 10, 200, 230]) {
      const msg = accountActionProblem(`Webhook subscription failed (code ${code}).`);
      expect(msg).toContain('権限');
      expect(msg).not.toContain('Metaアプリ');
    }
  });
  it('回数制限のときは待つよう案内し、設定変更へ誘導しない', () => {
    for (const code of [4, 17, 32, 429, 613, 80002]) {
      const msg = accountActionProblem(`Webhook subscription failed (code ${code}).`);
      expect(msg).toContain('待って');
      expect(msg).toContain(String(code));
      expect(msg).not.toContain('Metaアプリ');
    }
  });
  it('一部だけ設定できていないときは、足りない項目を残し、トークンの入れ直しを勧めない', () => {
    const msg = accountActionProblem('API error 400: Webhook subscription is incomplete: comments,messages');
    expect(msg).toContain('comments,messages');
    expect(msg).toContain('接続状態');
    expect(msg).not.toContain('トークン');
  });
  it('停止中・デフォルト停止・見つからない・接続不可を日本語にする', () => {
    expect(accountActionProblem('account is inactive')).toContain('「有効化」');
    expect(accountActionProblem('account is deactivated')).toContain('「有効化」');
    expect(accountActionProblem('default account cannot be deactivated')).toContain('デフォルト');
    expect(accountActionProblem('account not found')).toContain('再読み込み');
    expect(accountActionProblem('Could not reach Meta; subscription state is unknown.')).toContain('1分');
  });
  it('未知のメッセージはそのまま（API errorの接頭辞だけ除く）', () => {
    expect(accountActionProblem('API error 400: 何か')).toBe('何か');
  });
});
