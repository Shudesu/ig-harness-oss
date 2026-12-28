'use client'

import { useEffect, useRef, useState } from 'react'
import { cloudConnectApi, type CloudConnectStatus } from '@/lib/api'

/** Japanese explanation for the `result` Cloud puts on the return URL. */
export const CLOUD_RESULT_MESSAGES: Record<string, string> = {
  denied: 'Instagram で「許可」が選ばれなかったため、接続できませんでした。もう一度お試しいただくか、下のトークン手入力をご利用ください。',
  failed: 'Instagram との接続処理に失敗しました。時間をおいて再度お試しいただくか、下のトークン手入力をご利用ください。',
  invalid_state: '接続の有効期限（10分）が切れました。もう一度「Instagramでログイン」を押してください。',
  tenant_unavailable: 'この環境が Cloud 側で利用できない状態です。Cloud の管理画面をご確認ください。トークン手入力は引き続き使えます。',
  login_required: 'Cloud にログインしていないため接続できませんでした。Cloud にログインしてから再度お試しください。',
  not_configured: 'Instagram ログインはまだ準備中です（Meta アプリの審査前など）。下のトークン手入力で接続してください。',
}

export default function CloudLoginCard({ isOwner, onChanged, onAvailable }: { isOwner: boolean; onChanged: () => void | Promise<void>; onAvailable?: (available: boolean) => void }) {
  const [status, setStatus] = useState<CloudConnectStatus | null>(null)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const ran = useRef(false)

  useEffect(() => {
    if (ran.current) return
    ran.current = true
    void (async () => {
      // isOwner prop is set after mount; read the session value directly so the single auto-sync is not skipped.
      const owner = isOwner || sessionStorage.getItem('igh_staff_role') === 'owner'
      const here = new URL(window.location.href)
      let returned: string | null = null
      if (here.searchParams.get('connect') === 'ig') {
        returned = here.searchParams.get('result')
        for (const k of ['connect', 'result', 'tenant']) here.searchParams.delete(k)
        window.history.replaceState(null, '', here.pathname + (here.search || '') + here.hash)
        if (returned && CLOUD_RESULT_MESSAGES[returned]) setMessage({ kind: 'error', text: CLOUD_RESULT_MESSAGES[returned]! })
      }
      try {
        let st = await cloudConnectApi.status(`${here.origin}${here.pathname}`)
        setStatus(st)
        onAvailable?.(!!st.available)
        if (!st.available) return
        // Returned as "connected", or opened with Cloud configured but nothing saved yet: pull once.
        if (owner && (returned === 'connected' || st.autoSync) && !(returned && returned !== 'connected')) {
          setBusy(true)
          const r = await cloudConnectApi.sync(returned === 'connected')
          if (r.result === 'connected') {
            setMessage({ kind: 'ok', text: 'Instagram に接続しました。' })
            await onChanged()
          } else if (returned === 'connected' || r.result !== 'not_connected') {
            setMessage({ kind: 'error', text: r.message ?? '接続を確認できませんでした。' })
          }
          st = await cloudConnectApi.status(`${here.origin}${here.pathname}`)
          setStatus(st)
        }
      } catch { /* status is optional: manual entry below keeps working */ }
      finally { setBusy(false) }
    })()
  }, [isOwner, onChanged, onAvailable])

  if (status && !status.available && status.blocked === 'appsecret_proof') {
    return <p className="mb-3 text-[11px] text-kumo-subtle">この環境は App Secret Proof 必須設定のため、「Instagramでログイン」は使えません。下のフォームからトークンを入力してください。</p>
  }
  if (!status?.available) {
    return message ? <div className="mb-3 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700">{message.text}</div> : null
  }
  const reconnect = status.state === 'reconnect_required'
  return (
    <div id="ig-cloud-login" className="mb-4 rounded-lg border border-kumo-line p-4">
      <div className="text-sm font-semibold text-kumo-default">Instagram でログインして接続</div>
      <p className="text-[11px] text-kumo-subtle mt-1">トークンの貼り付けは不要です。Instagram の画面で「許可」を押すだけです。</p>
      {reconnect && (
        <div className="mt-3 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-800">
          Instagram との接続が切れています。もう一度「Instagramでログイン」から再接続してください。
        </div>
      )}
      {message && (
        <div className={`mt-3 rounded-lg px-3 py-2 text-xs border ${message.kind === 'ok' ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700'}`}>{message.text}</div>
      )}
      <div className="mt-3 flex items-center gap-3">
        {status.connectUrl && isOwner ? (
          <a href={status.connectUrl} className="inline-block rounded-lg px-4 py-2 text-sm font-semibold text-white" style={{ backgroundColor: '#E1306C' }}>
            {reconnect ? 'Instagramで再接続' : 'Instagramでログイン'}
          </a>
        ) : (
          <span className="text-xs text-kumo-subtle">{isOwner ? '接続先 URL を作成できません（管理画面の URL 設定をご確認ください）。' : 'オーナー権限が必要です。'}</span>
        )}
        {busy && <span className="text-xs text-kumo-subtle">確認中...</span>}
        {status.state === 'connected' && status.account && <span className="text-xs text-green-700">接続中: {status.account.username ? `@${status.account.username}` : status.account.igUserId}</span>}
      </div>
      <p className="text-[11px] text-kumo-subtle mt-3">うまくいかないときだけ、下の「アカウントを追加」にトークンを貼ってください。</p>
    </div>
  )
}
