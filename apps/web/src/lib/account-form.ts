/** Client-side tidy/validation for the "add Instagram account" form (mirrors the worker's normalisation). */
/** Zero-width / BOM / soft-hyphen characters that ride along when pasting from web pages. */
export function stripInvisible(value: string): string {
  return value.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u00AD\uFEFF]/g, '')
}

/** App Secret: all whitespace / invisible characters removed (it is a hex string). */
export function cleanAppSecret(value: string): string {
  return stripInvisible(value).replace(/\s+/g, '').replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
}

/** Verify Token: edges (incl. full-width space / newline) and invisible characters only. */
export function cleanVerifyToken(value: string): string {
  return stripInvisible(value).trim()
}

export function cleanToken(value: string): string {
  value = stripInvisible(value)
  const unwrap = (token: string) => token.trim().replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim()
  return unwrap(unwrap(value).replace(/^bearer\s+/i, '')).replace(/\s+/g, '')
}

export function cleanIgUserId(value: string): string {
  return stripInvisible(value).replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/\s+/g, '')
}

/** Japanese problem description, or null when the form values can be submitted. */
export function accountFormProblem(igUserId: string, accessToken: string): string | null {
  if (!cleanToken(accessToken)) return 'アクセストークンを入力してください（IGAA… または EAA… で始まる文字列）。'
  const id = cleanIgUserId(igUserId)
  if (id && !/^\d{1,64}$/.test(id)) {
    return 'IG User ID には数字のIDを入力してください（@ユーザー名ではありません）。分からない場合は空欄のままにすると、トークンから自動取得します。'
  }
  return null
}

/** Drop the transport prefix ("API error 400: ") so operators only see the guidance. */
export function friendlyApiMessage(message: string): string {
  return message.replace(/^API error:? ?\d*:? ?/, '').trim() || message
}

/**
 * 接続まわりの操作（Webhook購読・資格情報の保存・停止/有効化）が弾かれたときの文言。
 * 英語のAPIメッセージをそのまま出さず、「次にやること」を1つだけ返す。
 * 同じ操作を繰り返しても直らないものは、その旨を先頭に出す。
 */
export function accountActionProblem(message: string): string {
  const m = friendlyApiMessage(message)
  const code = /code (\d+)/.exec(m)?.[1]
  if (/^Webhook subscription failed/i.test(m)) {
    if (code === '190' || code === '401' || code === '400') {
      return 'Webhook購読ができませんでした。トークンの期限切れが原因のことが多いです。同じボタンを繰り返さず、先に「トークン更新」で新しいトークンを保存してください。'
    }
    // 回数制限（ig-sdk の rateLimited と同じコード）は待つしかない
    if (code && ['4', '17', '32', '429', '613', '80002'].includes(code)) {
      return `Instagramの回数制限にかかっています。同じボタンを繰り返さず、1時間ほど待ってからもう一度押してください。（コード ${code}）`
    }
    // 権限不足（Graph の 3・10・200番台）は、Webhook設定を直しても解消しない
    const n = Number(code)
    if (n === 3 || n === 10 || (n >= 200 && n <= 299)) {
      return 'Webhook購読ができませんでした。トークンに必要な権限がありません。同じボタンを繰り返さず、メッセージとコメントの権限を付けたトークンを作り直し、「トークン更新」で保存してください。'
    }
    return `Webhook購読ができませんでした。同じボタンを繰り返さず、Metaアプリの「Webhook」設定を開き、メッセージとコメントの購読が入っているか確認してください。${code ? `（コード ${code}）` : ''}`
  }
  if (/Webhook subscription is incomplete/i.test(m)) {
    // 送信は成功していて一部の項目だけ入っていない。トークンの問題とは限らないので、足りない項目を残して接続チェックへ誘導する
    const missing = /incomplete:\s*(.+)$/i.exec(m)?.[1]
    return `Webhook購読の一部が設定できていません${missing ? `（足りない項目: ${missing}）` : ''}。同じボタンを繰り返さず、「接続状態」ページで原因を確認してください。`
  }
  if (/Could not reach Meta/i.test(m)) return 'Instagram（Meta）につながりませんでした。1分ほど待ってから、もう一度押してください。'
  if (/default account cannot be deactivated/i.test(m)) return 'デフォルトのアカウントは停止できません。別のアカウントをデフォルトにしてから停止してください。'
  if (/inactive|deactivated/i.test(m)) return 'このアカウントは停止中です。先に「有効化」を押してください。'
  if (/account not found/i.test(m)) return 'アカウントが見つかりません。ページを再読み込みしてください。'
  return m
}

/** 失敗した操作を連打させないための待ち時間（ミリ秒）。 */
export const ACCOUNT_ACTION_COOLDOWN_MS = 8000
