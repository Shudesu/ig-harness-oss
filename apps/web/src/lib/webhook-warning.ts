import type { AppWebhookReport, ConnectionReport } from '@/lib/api'

/** The exact place in the Meta dashboard where the field switches live (all OFF by default). */
export const WEBHOOK_FIELD_LOCATION =
  'Meta のアプリ画面 → ユースケース → Instagram の API 設定 →「3. Webhooks を設定する」の下の Webhook フィールド（comments / messages / messaging_postbacks / messaging_referral など）'

export const WEBHOOK_FIELD_ACTION = `${WEBHOOK_FIELD_LOCATION}のスイッチがオフです。オンにしてください。`

export type WebhookWarning = {
  level: 'warn' | 'manual'
  title: string
  accountLine: string
  appLine: string
  action: string
} | null

/**
 * Decide whether to show the top-of-page warning. Account subscription
 * (subscribed_apps) and the Meta app's field subscription are different things;
 * both are shown on separate lines.
 */
export function webhookWarning(
  report: ConnectionReport | null,
  appWebhook: AppWebhookReport | null,
  lastWebhookEventAt: string | null,
): WebhookWarning {
  const subscribed = report?.webhook.state === 'ok'
  const accountLine = report
    ? `アカウントの購読: ${subscribed ? '購読済み' : report.webhook.state === 'unknown' ? '確認できず（再チェックしてください）' : '未購読・不足あり'}`
    : 'アカウントの購読: 未確認（「再チェック」を押してください）'
  const noEvents = !lastWebhookEventAt
  if (appWebhook?.status === 'fail' && appWebhook.missingFields.length > 0) {
    return {
      level: 'warn',
      title: 'Meta アプリ側の Webhook フィールドが不足しています',
      accountLine,
      appLine: `Meta アプリ側のフィールド購読: 不足（${appWebhook.missingFields.join(', ')}）`,
      action: WEBHOOK_FIELD_ACTION,
    }
  }
  if (appWebhook?.status === 'fail') {
    return {
      level: 'warn',
      title: 'Meta アプリ側の Webhook 設定に問題があります',
      accountLine,
      appLine: `Meta アプリ側のフィールド購読: 要確認${appWebhook.message ? `（${appWebhook.message}）` : ''}`,
      action: WEBHOOK_FIELD_ACTION,
    }
  }
  if (appWebhook?.status === 'ok') {
    if (subscribed && noEvents) {
      return {
        level: 'warn',
        title: '購読済みなのに Webhook を1件も受信していません',
        accountLine,
        appLine: 'Meta アプリ側のフィールド購読: 設定済み（API で確認）',
        action: `Meta アプリが開発モードでないか、コールバック URL を確認してください。念のため ${WEBHOOK_FIELD_LOCATION}のスイッチもオンか見てください。`,
      }
    }
    return null
  }
  // unknown (App Secret 無し等) or never checked
  if (subscribed && noEvents) {
    return {
      level: 'manual',
      title: '購読済みなのに Webhook を1件も受信していません',
      accountLine,
      appLine: 'Meta アプリ側のフィールド購読: 自動判定できません',
      action: `自動判定できません。次の場所を目で確認してください: ${WEBHOOK_FIELD_ACTION}`,
    }
  }
  if (appWebhook?.status === 'unknown') {
    return {
      level: 'manual',
      title: 'Meta アプリ側の Webhook フィールドを確認してください',
      accountLine,
      appLine: 'Meta アプリ側のフィールド購読: 自動判定できません',
      action: `自動判定できません。次の場所を目で確認してください: ${WEBHOOK_FIELD_ACTION}`,
    }
  }
  return null
}
