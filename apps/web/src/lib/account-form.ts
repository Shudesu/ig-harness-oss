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
