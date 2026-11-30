/** Client-side tidy/validation for the "add Instagram account" form (mirrors the worker's normalisation). */
export function cleanToken(value: string): string {
  const unwrap = (token: string) => token.trim().replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim()
  return unwrap(unwrap(value).replace(/^bearer\s+/i, '')).replace(/\s+/g, '')
}

export function cleanIgUserId(value: string): string {
  return value.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/\s+/g, '')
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
