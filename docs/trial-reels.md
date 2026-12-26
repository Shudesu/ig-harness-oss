# トライアルリールとして公開する

トライアルリールは、まずフォロワー以外に表示するリールです。管理画面・HTTP API・SDK・MCP から、即時投稿・予約投稿の両方で使えます。

全員（フォロワーを含む）への公開方法を1つ選びます。

| 値 | 動き |
|---|---|
| `SS_PERFORMANCE` | よく伸びたら、Instagram が自動で全員に公開します |
| `MANUAL` | Instagram アプリで、手動で全員に公開します |

## 管理画面

「投稿」でリールを選び、「最初に見せる相手」で指定します。選ばなければ、従来どおり通常のリールです。

## HTTP API

`post_type` に `trial_reel` を指定し、`media[0].trial_graduation` を付けます。どちらか一方だけの指定は拒否します。

```json
{
  "post_type": "trial_reel",
  "media": [{ "type": "video", "url": "https://example.com/reel.mp4", "trial_graduation": "SS_PERFORMANCE" }],
  "caption": "本文",
  "scheduled_at": "2027-01-10T09:00:00+09:00"
}
```

応答の `postType` は `reel` です。トライアルかどうかは `media[0].trialGraduation` で見分けます。

未対応の古い Worker は `trial_reel` を拒否します。指定が無視されて、通常のリールとして全員に公開されることはありません。

## SDK と MCP

- SDK: `postType: 'reel'` のまま、`media[0].trialGraduation` を指定します。
- MCP: `create_media_post` の `media[0].trial_graduation` を指定します。

## 注意

- トライアルリールを使えるかどうかは、Instagram がアカウントごとに決めます。使えないアカウントでは投稿が失敗することがあります。
- 公開済みの通常のリールは、トライアルリールに変えられません。
- 公開後にトライアル中かどうかを、IG Harness から確かめることはできません。Instagram アプリで確認してください。

出典: [Meta公式 Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/)
