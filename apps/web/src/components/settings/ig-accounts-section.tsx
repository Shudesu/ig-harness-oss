'use client'

import { useCallback, useEffect, useState } from 'react'
import { accountsApi, type ConnectionReport, type IgAccountSummary } from '@/lib/api'
import CloudLoginCard from '@/components/settings/cloud-login-card'
import ConnectionReportView from '@/components/connection-report'
import { useAccount } from '@/contexts/account-context'
import { accountFormProblem, cleanAppSecret, cleanIgUserId, cleanToken, cleanVerifyToken, friendlyApiMessage, accountActionProblem, ACCOUNT_ACTION_COOLDOWN_MS } from '@/lib/account-form'

const ACCENT = '#E1306C'
const APP_SECRET_LOCATION_HINT = 'Meta アプリのダッシュボード → ユースケース → Instagram の API 設定 画面上部の「Instagram app secret」（Facebook ログインの場合は アプリの設定 → ベーシック → アプリシークレット）。貼り付けた空白・改行は自動で除きます。'

/** Real expiry from debug_token when available; row epoch otherwise; 0 = 無期限. */
function formatExpiry(
  expiresAt: number | null,
  connectionType?: string,
  tokenDebug?: { status: string; expiresAt?: number | null; isValid?: boolean | null; missingScopes?: string[] } | null,
): string {
  // B-04: debug_token gives the real expiry even for Unified login tokens.
  const real = tokenDebug?.status === 'ok' && typeof tokenDebug.expiresAt === 'number' ? tokenDebug.expiresAt : null;
  if (real != null) {
    if (real === 0) return '無期限';
    const date = new Date(real * 1000).toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' });
    const daysLeft = Math.floor((real * 1000 - Date.now()) / 86_400_000);
    const suffix = daysLeft <= 14 && daysLeft > 0 ? `（あと${daysLeft}日）` : daysLeft <= 0 ? '（期限切れ）' : '';
    return `${date}${suffix}`;
  }
  if (connectionType === 'facebook_login') return expiresAt == null ? '自動更新なし（debug_token 未取得）' : new Date(expiresAt * 1000).toLocaleDateString('ja-JP');
  if (expiresAt == null) return '未取得';
  return new Date(expiresAt * 1000).toLocaleDateString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

/** 設定画面の先頭に「次にやること」を1つだけ出す。 */
function NextStep({ rows, loading, isOwner, cloudLoginAvailable }: { rows: IgAccountSummary[]; loading: boolean; isOwner: boolean; cloudLoginAvailable: boolean }) {
  if (loading) return null
  let text: string
  let href: string | null = null
  let label = ''
  if (!isOwner) {
    text = rows.length === 0 ? 'Instagram はまだつながっていません。オーナーに「アカウントを追加」を頼んでください。' : 'アカウントの管理はオーナーが行います。ここでは状態を見られます。'
  } else if (rows.length === 0) {
    text = cloudLoginAvailable ? 'まず「Instagramでログイン」を押して、「許可」を選んでください。' : 'まず、アクセストークンを貼って「アカウントを追加」を押してください。'
    href = cloudLoginAvailable ? '#ig-cloud-login' : '#ig-add-account'
    label = cloudLoginAvailable ? 'ログインへ進む' : '追加欄へ進む'
  } else if (rows.some((r) => r.isActive && !r.hasAppSecret)) {
    text = 'AppSecret✗ の行があります。その行の「資格情報を編集」で App Secret を入れて保存してください。'
  } else {
    text = 'つながっています。次は「接続状態」で、コメントとDMが届く状態か確認してください。'
    href = '/connection/'
    label = '接続状態を見る'
  }
  return (
    <div className="mb-4 rounded-lg border border-pink-200 bg-pink-50/50 px-4 py-3" role="status">
      <p className="text-[11px] font-semibold text-kumo-subtle">次にやること</p>
      <p className="text-sm text-kumo-default mt-0.5">{text}</p>
      {href && (
        <a href={href} className="inline-block mt-2 rounded-lg px-4 py-2 text-sm font-semibold text-white" style={{ backgroundColor: ACCENT }}>
          {label}
        </a>
      )}
    </div>
  )
}

export default function IgAccountsSection() {
  const { refreshAccounts } = useAccount()
  const [rows, setRows] = useState<IgAccountSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [isOwner, setIsOwner] = useState(false)
  const [cloudLoginAvailable, setCloudLoginAvailable] = useState(false)

  // New account form
  const [igUserId, setIgUserId] = useState('')
  const [accessToken, setAccessToken] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [verifyToken, setVerifyToken] = useState('')
  const [showAppFields, setShowAppFields] = useState(false)
  const [saving, setSaving] = useState(false)
  const [subscribeWebhooks, setSubscribeWebhooks] = useState(true)
  const [addResult, setAddResult] = useState<{ name: string; connection: ConnectionReport | null } | null>(null)

  // Per-row token update mini form
  const [tokenEditId, setTokenEditId] = useState<string | null>(null)
  const [tokenDraft, setTokenDraft] = useState('')
  const [tokenSaving, setTokenSaving] = useState(false)

  // Per-row credentials editing (B-01: app secret / verify token can now be
  // added to an existing account — the 403 root cause fix)
  const [credEditId, setCredEditId] = useState<string | null>(null)
  const [credDraft, setCredDraft] = useState<{ appSecret: string; verifyToken: string }>({ appSecret: '', verifyToken: '' })
  const [credSaving, setCredSaving] = useState(false)

  useEffect(() => {
    setIsOwner(sessionStorage.getItem('igh_staff_role') === 'owner')
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setRows(await accountsApi.list())
    } catch (err) {
      setError(err instanceof Error ? err.message : '読み込みに失敗しました')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const reloadAll = useCallback(async () => {
    await load()
    // Keep the sidebar account switcher in sync (names / active state)
    await refreshAccounts()
  }, [load, refreshAccounts])

  const handleAdd = async () => {
    if (!accessToken.trim()) return
    setError('')
    setAddResult(null)
    const problem = accountFormProblem(igUserId, accessToken)
    if (problem) { setError(problem); return }
    setSaving(true)
    try {
      const created = await accountsApi.create({
        igUserId: cleanIgUserId(igUserId) || undefined,
        accessToken: cleanToken(accessToken),
        ...(cleanAppSecret(appSecret) ? { appSecret: cleanAppSecret(appSecret) } : {}),
        ...(cleanVerifyToken(verifyToken) ? { verifyToken: cleanVerifyToken(verifyToken) } : {}),
        subscribeWebhooks,
      })
      setAddResult({
        name: created.username ? `@${created.username}` : created.igUserId,
        connection: created.connection ?? null,
      })
      setIgUserId('')
      setAccessToken('')
      setAppSecret('')
      setVerifyToken('')
      setShowAppFields(false)
      await reloadAll()
    } catch (err) {
      setError(err instanceof Error ? friendlyApiMessage(err.message) : 'アカウントの追加に失敗しました')
    } finally {
      setSaving(false)
    }
  }

  const handleTokenSave = async (account: IgAccountSummary) => {
    if (!tokenDraft.trim()) return
    setTokenSaving(true)
    setError('')
    try {
      await accountsApi.update(account.id, { accessToken: cleanToken(tokenDraft) })
      setTokenEditId(null)
      setTokenDraft('')
      await reloadAll()
    } catch (err) {
      setError(err instanceof Error ? friendlyApiMessage(err.message) : 'トークンの更新に失敗しました')
    } finally {
      setTokenSaving(false)
    }
  }

  const [subscribingId, setSubscribingId] = useState<string | null>(null)
  const [subscribeCooldowns, setSubscribeCooldowns] = useState<Record<string, boolean>>({})
  const [notice, setNotice] = useState('')

  const handleCredSave = async (account: IgAccountSummary) => {
    if (!cleanAppSecret(credDraft.appSecret) && !cleanVerifyToken(credDraft.verifyToken)) return
    setCredSaving(true)
    setError('')
    try {
      await accountsApi.update(account.id, {
        ...(cleanAppSecret(credDraft.appSecret) ? { appSecret: cleanAppSecret(credDraft.appSecret) } : {}),
        ...(cleanVerifyToken(credDraft.verifyToken) ? { verifyToken: cleanVerifyToken(credDraft.verifyToken) } : {}),
      })
      setCredEditId(null)
      setCredDraft({ appSecret: '', verifyToken: '' })
      setNotice('App Secret / Verify Token を保存しました。接続チェックを再実行しています…')
      // Re-run the connection check so health reflects the new secrets.
      try { await accountsApi.connectionCheck(account.id, false) } catch { /* surfaced via the connection page */ }
      setNotice('保存し、接続チェックを再実行しました。')
      await reloadAll()
    } catch (err) {
      setError(err instanceof Error ? accountActionProblem(err.message) : '資格情報の保存に失敗しました')
    } finally {
      setCredSaving(false)
    }
  }
  const handleSubscribe = async (account: IgAccountSummary) => {
    setSubscribingId(account.id)
    setError('')
    setNotice('')
    try {
      const result = await accountsApi.subscribeWebhooks(account.id)
      setNotice(`Webhook購読を設定しました（${result.fields.join(', ')}）`)
    } catch (err) {
      setError(err instanceof Error ? accountActionProblem(err.message) : 'Webhook購読に失敗しました')
      // 短い間に同じ操作を繰り返しても結果は変わらないので、少しだけ押せなくする
      setSubscribeCooldowns((prev) => ({ ...prev, [account.id]: true }))
      window.setTimeout(() => setSubscribeCooldowns((prev) => ({ ...prev, [account.id]: false })), ACCOUNT_ACTION_COOLDOWN_MS)
    } finally {
      setSubscribingId(null)
    }
  }

  const handleToggleActive = async (account: IgAccountSummary) => {
    const next = !account.isActive
    if (!next && !confirm(`「${account.username ? `@${account.username}` : account.igUserId}」の連携を解除（停止）しますか？\n解除中は Webhook 受信・配信が行われません。データは保持され、後から有効化できます`)) {
      return
    }
    setError('')
    try {
      await accountsApi.update(account.id, { isActive: next })
      await reloadAll()
    } catch (err) {
      setError(err instanceof Error ? accountActionProblem(err.message) : '状態の変更に失敗しました')
    }
  }

  return (
    <section className="bg-kumo-base rounded-xl border border-kumo-line p-6">
      <div className="mb-4">
        <h2 className="text-sm font-semibold text-kumo-default">📷 Instagram アカウント</h2>
        <p className="text-[11px] text-kumo-subtle mt-1">
          つないだアカウントは、サイドバーで切り替えられます
        </p>
      </div>

      {error && (
        <div className="mb-3 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700">
          {error}
        </div>
      )}

      {notice && (
        <div className="mb-3 bg-green-50 border border-green-200 rounded-lg px-3 py-2 text-xs text-green-700">
          {notice}
        </div>
      )}

      <NextStep rows={rows} loading={loading} isOwner={isOwner} cloudLoginAvailable={cloudLoginAvailable} />

      <CloudLoginCard isOwner={isOwner} onChanged={reloadAll} onAvailable={setCloudLoginAvailable} />

      {/* 一覧 */}
      {loading ? (
        <div className="text-sm text-kumo-subtle">読み込み中...</div>
      ) : rows.length === 0 ? (
        <div className="text-sm text-kumo-subtle text-center py-6 border border-dashed border-kumo-line rounded-lg">
          アカウントが未登録です
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] text-kumo-subtle border-b border-kumo-line">
                <th className="py-2 pr-3 font-medium">アカウント</th>
                <th className="py-2 pr-3 font-medium">IG User ID</th>
                <th className="py-2 pr-3 font-medium">トークン</th>
                <th className="py-2 pr-3 font-medium">資格情報</th>
                <th className="py-2 pr-3 font-medium">トークン期限</th>
                <th className="py-2 pr-3 font-medium">状態</th>
                {isOwner && <th className="py-2 font-medium">操作</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((account) => (
                <tr key={account.id} className="border-b border-gray-50 align-top">
                  <td className="py-2.5 pr-3">
                    <span className="font-medium text-kumo-default">
                      {account.username ? `@${account.username}` : account.igUserId}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 font-mono text-xs text-kumo-subtle">{account.igUserId}</td>
                  <td className="py-2.5 pr-3 font-mono text-xs text-kumo-subtle">{account.accessToken}</td>
                  <td className="py-2.5 pr-3 font-mono text-xs text-kumo-subtle">
                    <span className="inline-flex gap-1 items-center">
                      <span className={account.hasAppSecret ? 'text-green-600' : 'text-red-500'}>{account.hasAppSecret ? 'AppSecret✓' : 'AppSecret✗'}</span>
                      <span className={account.hasVerifyToken ? 'text-green-600' : 'text-kumo-subtle'}>{account.hasVerifyToken ? 'VerifyToken✓' : 'VerifyToken—'}</span>
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 text-xs text-kumo-subtle">{formatExpiry(account.tokenExpiresAt, account.connectionType, account.tokenDebug ?? null)}</td>
                  <td className="py-2.5 pr-3">
                    <span className="inline-flex items-center gap-1 flex-wrap">
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-kumo-tint text-kumo-subtle whitespace-nowrap">
                        {account.connectionType === 'facebook_login' ? '統合ログイン' : 'Instagramログイン'}
                      </span>
                      {account.isDefault && (
                        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-green-100 text-green-700">
                          デフォルト
                        </span>
                      )}
                      {!account.isActive && (
                        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-kumo-tint text-kumo-subtle">
                          停止中
                        </span>
                      )}
                    </span>
                  </td>
                  {isOwner && (
                    <td className="py-2.5 pr-3">
                      {credEditId === account.id ? (
                        <div className="flex flex-col gap-1">
                          <input
                            type="password"
                            value={credDraft.appSecret}
                            onChange={(e) => setCredDraft((d) => ({ ...d, appSecret: e.target.value }))}
                            placeholder="Meta App の App Secret"
                            autoFocus
                            className="w-48 px-2 py-1 border border-kumo-line rounded text-xs font-mono focus:outline-none focus:ring-2 focus:ring-[#E1306C] placeholder:text-gray-300 placeholder:font-normal"
                          />
                          <input
                            type="password"
                            value={credDraft.verifyToken}
                            onChange={(e) => setCredDraft((d) => ({ ...d, verifyToken: e.target.value }))}
                            placeholder="Webhook 検証用 Verify Token"
                            className="w-48 px-2 py-1 border border-kumo-line rounded text-xs font-mono focus:outline-none focus:ring-2 focus:ring-[#E1306C] placeholder:text-gray-300 placeholder:font-normal"
                          />
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleCredSave(account)}
                              disabled={credSaving || (!cleanAppSecret(credDraft.appSecret) && !cleanVerifyToken(credDraft.verifyToken))}
                              className="px-2 py-1 text-xs text-white rounded disabled:opacity-50"
                              style={{ backgroundColor: ACCENT }}
                            >
                              {credSaving ? '...' : '保存して再チェック'}
                            </button>
                            <button
                              type="button"
                              onClick={() => { setCredEditId(null); setCredDraft({ appSecret: '', verifyToken: '' }) }}
                              className="px-2 py-1 text-xs text-kumo-subtle bg-kumo-base border border-kumo-line rounded hover:bg-kumo-canvas"
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => { setCredEditId(account.id); setCredDraft({ appSecret: '', verifyToken: '' }) }}
                          className="px-2 py-1 text-xs text-kumo-subtle bg-kumo-base border border-kumo-line rounded hover:bg-kumo-canvas whitespace-nowrap"
                        >
                          資格情報を編集
                        </button>
                      )}
                    </td>
                  )}
                  {isOwner && (
                    <td className="py-2.5">
                      {tokenEditId === account.id ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="password"
                            value={tokenDraft}
                            onChange={(e) => setTokenDraft(e.target.value)}
                            placeholder="新しいアクセストークン"
                            autoFocus
                            className="w-44 px-2 py-1 border border-kumo-line rounded text-xs font-mono focus:outline-none focus:ring-2 focus:ring-[#E1306C] placeholder:text-gray-300 placeholder:font-normal"
                          />
                          <button
                            type="button"
                            onClick={() => handleTokenSave(account)}
                            disabled={tokenSaving || !tokenDraft.trim()}
                            className="px-2 py-1 text-xs text-white rounded disabled:opacity-50"
                            style={{ backgroundColor: ACCENT }}
                          >
                            {tokenSaving ? '...' : '保存'}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setTokenEditId(null); setTokenDraft('') }}
                            className="px-2 py-1 text-xs text-kumo-subtle bg-kumo-base border border-kumo-line rounded hover:bg-kumo-canvas"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => { setTokenEditId(account.id); setTokenDraft('') }}
                            className="px-2 py-1 text-xs text-kumo-subtle bg-kumo-base border border-kumo-line rounded hover:bg-kumo-canvas whitespace-nowrap"
                          >
                            トークン更新
                          </button>
                          {account.isActive && (
                            <button
                              type="button"
                              onClick={() => handleSubscribe(account)}
                              disabled={subscribingId === account.id || subscribeCooldowns[account.id]}
                              className="px-2 py-1 text-xs text-kumo-subtle bg-kumo-base border border-kumo-line rounded hover:bg-kumo-canvas whitespace-nowrap disabled:opacity-50"
                            >
                              {subscribingId === account.id ? '...' : subscribeCooldowns[account.id] ? '少し待ってください' : 'Webhook購読'}
                            </button>
                          )}
                          {/* デフォルトアカウントは停止不可（API でも 400） */}
                          {!account.isDefault && (
                            <button
                              type="button"
                              onClick={() => handleToggleActive(account)}
                              className={`px-2 py-1 text-xs rounded border whitespace-nowrap ${
                                account.isActive
                                  ? 'text-red-500 bg-kumo-base border-red-200 hover:bg-red-50'
                                  : 'text-green-600 bg-kumo-base border-green-200 hover:bg-green-50'
                              }`}
                            >
                              {account.isActive ? '解除' : '有効化'}
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 追加フォーム（owner のみ） */}
      {isOwner && (
        <div id="ig-add-account" className="mt-5 pt-5 border-t border-kumo-line">
          <h3 className="text-xs font-semibold text-kumo-default mb-3">アカウントを追加</h3>
          <ol className="text-xs text-kumo-default mb-2 list-decimal pl-5 space-y-0.5">
            <li>アクセストークンを下の欄に貼る</li>
            <li>「アカウントを追加」を押す</li>
            <li>追加した行の「Webhook購読」を押す（下のチェックが入っていれば自動）</li>
          </ol>
          <details className="mb-3 text-[11px] text-kumo-subtle">
            <summary className="cursor-pointer">詳しい説明（困ったときだけ）</summary>
            <p className="mt-1">保存前にInstagramへ接続し、User IDを確認します。DM・コメント・投稿の権限はMeta側でも確認してください。長期トークンを使用してください。EAAで始まるトークン（新しいMetaアプリの「統合ログイン」）は自動で統合ログイン扱いになり、IG User ID を空欄にするとFacebookページ経由で探します。見つからないときはMetaアプリ画面に出ている Instagram のIDを入れてください。</p>
          </details>
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3">
              <div>
                <label className="block text-xs font-medium text-kumo-subtle mb-1">
                  IG User ID（任意・数字のIDのみ。@ユーザー名ではありません。空欄なら自動取得）
                </label>
                <input
                  type="text"
                  value={igUserId}
                  onChange={(e) => setIgUserId(e.target.value)}
                  placeholder="空欄で自動取得"
                  className="w-full px-3 py-2 border border-kumo-line rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#E1306C] font-mono placeholder:text-gray-300 placeholder:font-normal"
                />
              </div>

            </div>
            <div>
              <label className="block text-xs font-medium text-kumo-subtle mb-1">
                アクセストークン <span className="text-red-400">*</span>
              </label>
              <input
                type="password"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                placeholder="IGAA…（Instagramログイン）または EAA…（統合ログイン）"
                className="w-full px-3 py-2 border border-kumo-line rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#E1306C] font-mono placeholder:text-gray-300 placeholder:font-normal"
              />
            </div>

            {/* 別 Meta App 設定（折りたたみ） */}
            <div>
              <button
                type="button"
                onClick={() => setShowAppFields((v) => !v)}
                className="flex items-center gap-1 text-xs text-kumo-subtle hover:text-kumo-default"
              >
                <svg
                  className={`w-3 h-3 transition-transform ${showAppFields ? 'rotate-90' : ''}`}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
                別 Meta App を使う場合
              </button>
              {showAppFields && (
                <div className="mt-2 space-y-3 pl-4 border-l-2 border-kumo-line">
                  <p className="text-[11px] text-kumo-subtle">
                    省略時はデフォルトアカウントと同じ Meta App の設定を使います
                  </p>
                  <div>
                    <label className="block text-xs font-medium text-kumo-subtle mb-1">App Secret</label>
                    <input
                      type="password"
                      value={appSecret}
                      onChange={(e) => setAppSecret(e.target.value)}
                      placeholder="Meta App の App Secret"
                      className="w-full px-3 py-2 border border-kumo-line rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#E1306C] font-mono placeholder:text-gray-300 placeholder:font-normal"
                    />
                    <p className="mt-1 text-[11px] text-kumo-subtle">{APP_SECRET_LOCATION_HINT}</p>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-kumo-subtle mb-1">Verify Token</label>
                    <input
                      type="password"
                      value={verifyToken}
                      onChange={(e) => setVerifyToken(e.target.value)}
                      placeholder="Webhook 検証用トークン"
                      className="w-full px-3 py-2 border border-kumo-line rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#E1306C] font-mono placeholder:text-gray-300 placeholder:font-normal"
                    />
                  </div>
                </div>
              )}
            </div>

            <label className="flex items-center gap-2 text-xs text-kumo-default cursor-pointer">
              <input
                type="checkbox"
                checked={subscribeWebhooks}
                onChange={(e) => setSubscribeWebhooks(e.target.checked)}
                className="w-4 h-4 rounded border-kumo-line"
              />
              Webhook購読を自動で行う（コメント・メッセージを受信するために必要）
            </label>

            <div className="pt-1">
              <button
                type="button"
                onClick={handleAdd}
                disabled={saving || !accessToken.trim()}
                className="px-4 py-2 rounded-lg text-sm font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: ACCENT }}
              >
                {saving ? '追加中...' : 'アカウントを追加'}
              </button>
            </div>

            {addResult && (
              <div className="rounded-lg border border-green-200 bg-green-50/40 p-3 space-y-2" role="status">
                <p className="text-xs font-semibold text-green-800">
                  {addResult.name} を追加しました。購読結果・権限チェック:
                </p>
                {addResult.connection ? (
                  <ConnectionReportView report={addResult.connection} />
                ) : (
                  <p className="text-xs text-kumo-subtle">
                    接続チェックの結果は返されませんでした。「接続状態」ページで再チェックできます。
                  </p>
                )}
                <a href="/connection/" className="inline-block text-xs underline text-kumo-subtle hover:text-[#E1306C]">
                  接続状態ページで確認する →
                </a>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
