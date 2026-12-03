# Cloud ダッシュボードの「APIキーで開く」を SSO に切り替えるための変更点（T-806）

IG Harness 側の受け口（`GET /admin/sso`）はこの PR で追加。Cloud（lharness-cloud）側で必要な変更は次のとおり。

## 前提（デプロイ順）
1. IG Harness の各テナント Worker に本 PR を配布し、migration 0028（`admin_sso_jti`）を適用。
2. 各テナント Worker に secret `ADMIN_SSO_SECRET` を投入。値は他の Harness と同じく `deriveTenantSsoSecret(tenantId, SSO_MASTER_KEY)` の出力（Cloud の provisioner が LINE / X / Threads にしているのと同じ手順に Instagram を含める）。未投入の Worker は常に 403 になるだけで、API キーログインは従来どおり使える。
3. 管理画面を Worker に同梱（`[assets]`）する配布では、`[assets]` に `binding = "ASSETS"` を入れる（無いと受け口が別ホストの管理画面と判断し、token を使用済みにしたうえで `ADMIN_ORIGIN` へ飛ばすか、未設定なら 403 になる）。さらに `not_found_handling = "single-page-application"` を使う場合は、`[assets]` に `run_worker_first = ["/admin/sso"]` を入れる（既に指定があれば `/admin/sso` を足す）。無いと、ブラウザで開いたときに Worker を通らず管理画面の HTML が返り、token が交換されないことがある。
4. 管理画面と Worker API が同一 origin（同梱）か、同一サイトの独自ドメインであることを確認する。また、Cloud がリンクを飛ばす先（テナントの `worker_url`）の origin が、管理画面が API を呼ぶ origin（`NEXT_PUBLIC_API_URL`、同梱なら表示中の origin）と完全に一致することをテナントごとに確認する。Cookie は発行したホスト名にしか送られないので、同じ Worker でも `worker_url` が `*.workers.dev`、管理画面の API が独自ドメインだと、API キーログインはできても SSO はログインできない。一致しないテナントは、`worker_url` を API の origin に揃えるまで切替の対象にしない。別サイト（例: `*.pages.dev` の管理画面と `*.workers.dev` の Worker）はサードパーティ Cookie を拒否するブラウザ（Safari の既定など）でログインできず、1回限りのリンクだけが消費されるので、Cloud 切替の対象にしない。
5. token は URL に載るため、Workers Logs の invocation log（`[observability]` 有効時）に残り得る。受け口は署名が正しい token を成功・失敗にかかわらず使用済みにする（使用済み記録の DB 書き込み自体が失敗した場合は、期限まで有効なまま）。ログの閲覧権限を持つ人を絞る。URL を残さない場合は `[observability.logs]` の `invocation_logs = false`（全リクエストの記録が消える）。
6. 1〜4 を満たすテナントだけ、下の Cloud 切替を有効にする（先に切り替えるとログインできない）。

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
