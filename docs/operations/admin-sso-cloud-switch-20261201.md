# Cloud ダッシュボードの「APIキーで開く」を SSO に切り替えるための変更点（T-806）

IG Harness 側の受け口（`GET /admin/sso`）はこの PR で追加。Cloud（lharness-cloud）側で必要な変更は次のとおり。

## 前提（デプロイ順）
1. IG Harness の各テナント Worker に本 PR を配布し、migration 0028（`admin_sso_jti`）を適用。
2. 各テナント Worker に secret `ADMIN_SSO_SECRET` を投入。値は他の Harness と同じく `deriveTenantSsoSecret(tenantId, SSO_MASTER_KEY)` の出力（Cloud の provisioner が LINE / X / Threads にしているのと同じ手順に Instagram を含める）。未投入の Worker は常に 403 になるだけで、API キーログインは従来どおり使える。
3. 1・2 が済んだテナントだけ、下の Cloud 切替を有効にする（先に切り替えると 403 ページになる）。

## Cloud 側の変更
- `console/src/pages/Overview.tsx:234-253`: product が `instagram` のときも、他の Harness と同じ `/api/my/admin-sso?tenant=<id>` へのリンク（ボタン名は「管理画面を開く」）にする。「APIキーで開く」の分岐を外す。
- `console/src/onboarding.ts` の `adminConnectHref`: Instagram だけ接続設定ページに飛ばしている分岐を外し、他と同じ `…/api/my/admin-sso?tenant=<id>&destination=connect` にする。IG 側は `destination=connect` を `/settings`（Instagram 接続カードのある画面）に解釈する。
- `src/app.ts:1586-1669`（`/api/my/admin-sso`）自体は変更不要。`worker_url` へ `…/admin/sso?token=…&destination=…` を 302 するだけで、IG もこの契約に乗る。
- `src/provision.ts`（と再配布・更新経路）: Instagram テナントの Worker 作成・更新時に `ADMIN_SSO_SECRET` を secret として入れる。既存テナントは一括投入が必要。
- `docs/onboarding/admin-sso-destination.md` の「Instagram はいまは SSO が無く」の注記を更新。
- 開通メールの文面: 管理画面は Cloud の「管理画面を開く」から入る、API キーは MCP / API 連携用、と他 Harness と揃える（API キーは引き続き再表示・再発行不可のまま）。

## 確認方法（切替後）
- Cloud から「管理画面を開く」→ 管理画面がログイン済みで開く（URL に token が残らない・API キー入力なし）。
- 同じ URL を戻るボタンなどで再度開くと 403 ページ（1回限り）。
