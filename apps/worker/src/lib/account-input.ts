/**
 * Normalisation + operator-facing messages for "connect an Instagram account".
 *
 * Operators paste tokens from the Meta dashboard and often bring along a
 * trailing newline, wrapping quotes or a "Bearer " prefix, or type "@name" in
 * the numeric IG user ID field. Those used to be rejected with an opaque
 * English 400 and users gave up; clean up what is unambiguous and explain the
 * rest in Japanese with the next step.
 */

/** Strip whitespace/newlines, wrapping quotes and a "Bearer " prefix from a pasted token. */
export function normalizeAccessToken(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const unwrap = (token: string) => token.trim().replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim();
  return unwrap(unwrap(value).replace(/^bearer\s+/i, '')).replace(/\s+/g, '');
}

/** Full-width digits to ASCII, drop spaces; blank becomes undefined (= auto-detect). */
export function normalizeIgUserId(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return value;
  const ascii = value.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/\s+/g, '');
  return ascii === '' ? undefined : ascii;
}

export function igUserIdProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value === 'string' && /^\d{1,64}$/.test(value)) return null;
  if (typeof value === 'string' && /^@?[A-Za-z0-9._]+$/.test(value) && /\D/.test(value))
    return 'IG User ID には数字のIDを入力してください（@ユーザー名ではありません）。分からない場合は空欄のままにすると、トークンから自動取得します。';
  return 'IG User ID は数字のみで入力してください。分からない場合は空欄のままにすると、トークンから自動取得します。';
}

export const TOKEN_REQUIRED_MESSAGE = 'アクセストークンを入力してください（IGAA… または EAA… で始まる文字列）。';
export const TOKEN_TOO_LONG_MESSAGE = 'アクセストークンが長すぎます。余計な文字が混ざっていないか確認して、トークンだけを貼り付け直してください。';

/** Japanese guidance for a Meta rejection; `replace` is true for token replacement. */
export function tokenValidationMessage(code: number | undefined, status: number | undefined, connectionType: string, replace = false): string {
  const kept = replace ? '既存の資格情報はそのまま保持されています。' : 'アカウントはまだ保存されていません。';
  const label = code ?? status ?? '不明';
  let hint: string;
  if (code === 190 || status === 401) hint = 'トークンが無効または期限切れです。Meta アプリ管理画面で新しいトークンを生成し、トークン全体（IGAA… / EAA…）をコピーし直してください。';
  else if (code === 10 || code === 200 || code === 3) hint = connectionType === 'facebook_login'
    ? 'このトークンに必要な権限がありません。統合ログイン（Facebook ログイン）の instagram_basic などの権限と、Instagram ビジネスアカウントの紐付けを確認してください。'
    : 'このトークンに必要な権限がありません。Instagram ログインの権限（instagram_business_basic など）を付与してトークンを作り直してください。';
  else if (code === 4 || code === 17 || code === 32 || code === 613 || status === 429) hint = 'Meta 側のリクエスト制限にかかっています。数分待ってからもう一度お試しください。';
  else hint = connectionType === 'facebook_login'
    ? '統合ログイン（Facebook ログイン）の権限と Instagram ビジネスアカウントの紐付けを確認してください。'
    : 'Instagram ログインの権限を確認してください。';
  return `Instagram のトークン確認に失敗しました（コード ${label}）。${hint}${kept}`;
}

export const META_UNREACHABLE_MESSAGE = 'Instagram（Meta）に接続できませんでした。少し待ってからもう一度お試しください。アカウントは保存されていません。';

/** Translate the validator's known English errors; unknown messages pass through. */
export function translateValidationError(message: string, replace = false): string {
  if (message.startsWith('No Instagram professional account was found')) return 'このトークンから Instagram プロアカウントが見つかりませんでした。IG User ID（数字）を入力するか、Instagram ビジネスアカウントとの紐付けを確認してください。';
  if (message.startsWith('This token can see')) return `このトークンは複数の Instagram アカウントを参照できます。接続したいアカウントの IG User ID（数字）を入力してください。（${message.split(': ').slice(1).join(': ')}）`;
  if (message === 'Token belongs to a different Instagram user_id') return replace ? '更新するアカウントのアクセストークンを貼り付けてください。既存の資格情報はそのまま保持されています。' : 'このトークンは、入力した IG User ID とは別のアカウントのものです。IG User ID を空欄にするか、正しいIDに直してください。';
  if (message.startsWith('Instagram App Secret is required')) return 'App Secret が必要です。「別 Meta App を使う場合」に App Secret を入力してください。';
  if (message.startsWith('Instagram Login token did not return') || message.startsWith('Facebook Login token could not read')) return 'トークンからアカウント情報（ID・ユーザー名）を取得できませんでした。トークンの種類（Instagram ログイン / 統合ログイン）と権限を確認してください。';
  if (message.startsWith('The linked Facebook Page did not return')) return '紐付いた Facebook ページのアクセストークンを取得できませんでした。pages_show_list / pages_manage_metadata 権限と、ページの管理権限を確認してください。';
  return message;
}
