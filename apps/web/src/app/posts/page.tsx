'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  mediaPostsApi,
  type MediaPostApi,
  type MediaPostMediaItem,
  type MediaPostType,
} from '@/lib/api'
import Header from '@/components/layout/header'
import { prepareReelCover } from '@/lib/reel-cover'

const TYPE_LABELS: Record<MediaPostType, string> = {
  feed_image: 'フィード画像',
  carousel: 'カルーセル',
  reel: 'リール',
  story: 'ストーリー',
}

const STATUS_BADGES: Record<string, { label: string; bg: string; fg: string }> = {
  scheduled: { label: '予約済み', bg: '#EFF6FF', fg: '#1D4ED8' },
  processing: { label: '処理中', bg: '#FEF9C3', fg: '#A16207' },
  published: { label: '公開済み', bg: '#ECFDF5', fg: '#047857' },
  failed: { label: '失敗', bg: '#FEF2F2', fg: '#B91C1C' },
  canceled: { label: 'キャンセル', bg: '#F3F4F6', fg: '#6B7280' },
}

function acceptForType(postType: MediaPostType): string {
  if (postType === 'reel') return 'video/mp4,video/quicktime'
  if (postType === 'feed_image') return 'image/jpeg'
  return 'image/jpeg,video/mp4,video/quicktime'
}

function pickerLabelForType(postType: MediaPostType): string {
  if (postType === 'reel') return '動画を選択'
  if (postType === 'carousel') return '画像・動画を選択(2〜10枚)'
  if (postType === 'story') return '画像または動画を選択'
  return '画像を選択'
}

function pickerHintForType(postType: MediaPostType): string {
  if (postType === 'reel') return 'MP4 / MOV、100MBまで'
  if (postType === 'feed_image') return 'JPEG画像、5MBまで'
  return 'JPEG画像 5MBまで・動画 100MBまで(MP4/MOV)'
}

export default function PostsPage() {
  const [posts, setPosts] = useState<MediaPostApi[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [quota, setQuota] = useState<{ quotaUsage: number; quotaTotal: number } | null>(null)

  // form state
  const [postType, setPostType] = useState<MediaPostType>('feed_image')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [mediaItems, setMediaItems] = useState<MediaPostMediaItem[]>([])
  const [coverMode, setCoverMode] = useState<'auto' | 'image' | 'frame'>('auto')
  const [coverUrl, setCoverUrl] = useState('')
  const [thumbSeconds, setThumbSeconds] = useState('0')
  const [videoDuration, setVideoDuration] = useState<number | null>(null)
  const [coverUploading, setCoverUploading] = useState(false)
  const [trial, setTrial] = useState<'' | 'MANUAL' | 'SS_PERFORMANCE'>('')
  const [caption, setCaption] = useState('')
  const [mode, setMode] = useState<'now' | 'schedule'>('now')
  const [scheduledAt, setScheduledAt] = useState('')
  const [uploading, setUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [items, limit] = await Promise.all([
        mediaPostsApi.list(),
        mediaPostsApi.publishingLimit().catch(() => null),
      ])
      setPosts(items)
      setQuota(limit)
    } catch (err) {
      setError(err instanceof Error ? err.message : '読み込みに失敗しました')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setUploading(true)
    setFormError('')
    try {
      const uploaded: MediaPostMediaItem[] = []
      for (const file of Array.from(files)) {
        if (file.type.startsWith('image/') && file.type !== 'image/jpeg') throw new Error('Instagramへの画像投稿にはJPEGを使用してください。DM用の画像アップロードとは対応形式が異なります。')
        const { url } = await mediaPostsApi.uploadMedia(file)
        uploaded.push({ url, type: file.type.startsWith('video/') ? 'video' : 'image' })
      }
      setVideoDuration(null)
      setMediaItems((prev) => postType === 'carousel' ? [...prev, ...uploaded] : uploaded)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'アップロードに失敗しました')
    } finally {
      setUploading(false)
    }
  }

  const handleCover = async (file: File | undefined) => {
    if (!file) return
    setCoverUploading(true)
    setCoverUrl('')
    setFormError('')
    try {
      const jpeg = await prepareReelCover(file)
      const { url } = await mediaPostsApi.uploadMedia(jpeg, 'reel-cover')
      setCoverUrl(url)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '表紙のアップロードに失敗しました')
    } finally {
      setCoverUploading(false)
    }
  }

  const submit = async () => {
    setFormError('')
    if (mediaItems.length === 0) {
      setFormError('メディアをアップロードしてください')
      return
    }
    if (mode === 'schedule' && !scheduledAt) {
      setFormError('予約日時を指定してください')
      return
    }
    let media = mediaItems
    if (postType === 'reel') {
      if (coverMode === 'image' && !coverUrl) {
        setFormError('表紙画像をアップロードしてください')
        return
      }
      const offset = Math.round(Number(thumbSeconds) * 1000)
      if (coverMode === 'frame' && (!thumbSeconds.trim() || !Number.isSafeInteger(offset) || Number(thumbSeconds) < 0 ||
          (videoDuration !== null && offset >= videoDuration * 1000))) {
        setFormError('表紙の位置は0秒以上、動画の長さ未満で指定してください')
        return
      }
      media = mediaItems.map((item) => ({
        ...item,
        ...(coverMode === 'image' ? { coverUrl } : {}),
        ...(coverMode === 'frame' ? { thumbOffset: offset } : {}),
        ...(trial ? { trialGraduation: trial } : {}),
      }))
    }
    setSubmitting(true)
    try {
      await mediaPostsApi.create({
        postType,
        media,
        caption: caption || undefined,
        scheduledAt: mode === 'schedule' ? new Date(scheduledAt).toISOString() : undefined,
      })
      setMediaItems([])
      setCoverMode('auto')
      setCoverUrl('')
      setThumbSeconds('0')
      setTrial('')
      setVideoDuration(null)
      setCaption('')
      setScheduledAt('')
      setMode('now')
      await load()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '投稿の作成に失敗しました')
    } finally {
      setSubmitting(false)
    }
  }

  const cancel = async (id: string) => {
    if (!window.confirm('この予約投稿をキャンセルしますか?')) return
    try {
      await mediaPostsApi.cancel(id)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'キャンセルに失敗しました')
    }
  }

  const publishNow = async (id: string) => {
    if (!window.confirm('今すぐ公開しますか? Instagram に公開投稿されます。')) return
    try {
      await mediaPostsApi.publishNow(id)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '公開に失敗しました')
    }
  }

  return (
    <div>
      <Header title="投稿" />
      <p className="text-xs text-kumo-subtle mb-3">投稿画像はJPEG、外部素材は公開HTTPS URLを使用してください。動画を含むカルーセルは素材の準備完了を待って公開します。</p>
      <div style={{ maxWidth: 960 }}>
        {quota && (
          <p style={{ fontSize: 13, color: '#6B7280', marginBottom: 16 }}>
            24時間の投稿枠: {quota.quotaUsage}/{quota.quotaTotal}
          </p>
        )}

        {/* ─── 新規投稿フォーム ─── */}
        <section style={{ border: '1px solid #E5E7EB', borderRadius: 12, padding: 20, marginBottom: 32 }}>
          <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 16 }}>新規投稿</h2>

          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            {(Object.keys(TYPE_LABELS) as MediaPostType[]).map((t) => (
              <button
                key={t}
                disabled={uploading || coverUploading || submitting}
                onClick={() => {
                  setPostType(t)
                  setMediaItems([])
                  setCoverMode('auto')
                  setCoverUrl('')
                  setThumbSeconds('0')
                  setVideoDuration(null)
                }}
                style={{
                  padding: '6px 14px',
                  borderRadius: 20,
                  border: '1px solid',
                  borderColor: postType === t ? '#E1306C' : '#D1D5DB',
                  background: postType === t ? '#FDF2F8' : 'white',
                  color: postType === t ? '#E1306C' : '#374151',
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                {TYPE_LABELS[t]}
              </button>
            ))}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept={acceptForType(postType)}
            multiple={postType === 'carousel'}
            onChange={(e) => {
              void handleFiles(e.target.files)
              // allow re-selecting the same file after removal
              e.target.value = ''
            }}
            disabled={uploading || coverUploading || submitting}
            style={{ display: 'none' }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading || coverUploading || submitting}
            style={{
              width: '100%',
              padding: '20px 16px',
              border: '2px dashed #D1D5DB',
              borderRadius: 12,
              background: '#FAFAFA',
              color: '#374151',
              fontSize: 14,
              cursor: uploading ? 'default' : 'pointer',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 4,
              opacity: uploading ? 0.7 : 1,
            }}
          >
            <span style={{ fontSize: 22 }} aria-hidden="true">{uploading ? '⏳' : '📁'}</span>
            <span style={{ fontWeight: 600 }}>
              {uploading ? 'アップロード中…' : pickerLabelForType(postType)}
            </span>
            {!uploading && (
              <span style={{ fontSize: 12, color: '#9CA3AF' }}>{pickerHintForType(postType)}</span>
            )}
          </button>

          {mediaItems.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '12px 0' }}>
              {mediaItems.map((item, i) => (
                <div key={i} style={{ position: 'relative' }}>
                  {item.type === 'image' ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={item.url} alt="" style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 8 }} />
                  ) : (
                    <video src={item.url} preload="metadata" muted playsInline
                      onLoadedMetadata={(e) => {
                        if (postType === 'reel' && Number.isFinite(e.currentTarget.duration)) setVideoDuration(e.currentTarget.duration)
                      }}
                      style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 8 }} />
                  )}
                  <button
                    disabled={uploading || coverUploading || submitting}
                    onClick={() => { setMediaItems((prev) => prev.filter((_, j) => j !== i)); setVideoDuration(null) }}
                    style={{ position: 'absolute', top: -6, right: -6, width: 20, height: 20, borderRadius: 10, border: 'none', background: '#111827', color: 'white', fontSize: 11, cursor: 'pointer' }}
                    aria-label="削除"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {postType === 'reel' && (
            <fieldset disabled={coverUploading || uploading || submitting} style={{ border: '1px solid #E5E7EB', borderRadius: 8, padding: 12, margin: '16px 0' }}>
              <legend style={{ fontSize: 14, fontWeight: 600 }}>リールの表紙</legend>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 13 }}>
                <label><input type="radio" name="reel-cover" checked={coverMode === 'auto'} onChange={() => setCoverMode('auto')} /> 自動</label>
                <label><input type="radio" name="reel-cover" checked={coverMode === 'image'} onChange={() => setCoverMode('image')} /> 画像をアップロード</label>
                <label><input type="radio" name="reel-cover" checked={coverMode === 'frame'} onChange={() => setCoverMode('frame')} /> 動画内の位置を指定</label>
              </div>
              {coverMode === 'image' && (
                <div style={{ marginTop: 12 }}>
                  <label style={{ display: 'block', fontSize: 13 }}>
                    表紙画像（JPG / PNG / WebP、5MBまで）
                    <input type="file" accept="image/jpeg,image/png,image/webp" style={{ display: 'block', marginTop: 8 }} onChange={(e) => {
                      void handleCover(e.target.files?.[0])
                      e.target.value = ''
                    }} />
                  </label>
                  {coverUploading && <p role="status" style={{ fontSize: 13 }}>表紙をアップロード中…</p>}
                  {coverUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={coverUrl} alt="選択したリールの表紙" style={{ width: 108, height: 192, objectFit: 'contain', marginTop: 8, borderRadius: 6 }} />
                  )}
                  <p style={{ fontSize: 12, color: '#6B7280', marginTop: 8 }}>縦長9:16を推奨します。画像は予約投稿用に保存されます。公開が完了するまで画像一覧から削除しないでください。</p>
                </div>
              )}
              {coverMode === 'frame' && (
                <label style={{ display: 'block', fontSize: 13, marginTop: 12 }}>
                  動画の先頭から
                  <input type="number" min="0" step="0.001" value={thumbSeconds} onChange={(e) => setThumbSeconds(e.target.value)} style={{ width: 100, margin: '0 8px', padding: 6, border: '1px solid #D1D5DB', borderRadius: 6 }} />
                  秒のフレームを表紙にする
                  {videoDuration !== null && <span style={{ display: 'block', color: '#6B7280', marginTop: 4 }}>動画の長さ: {videoDuration.toFixed(2)}秒（指定位置はこの長さ未満）</span>}
                </label>
              )}
            </fieldset>
          )}

          {postType === 'reel' && (
            <fieldset disabled={submitting} style={{ border: '1px solid #E5E7EB', borderRadius: 8, padding: 12, margin: '16px 0' }}>
              <legend style={{ fontSize: 14, fontWeight: 600 }}>最初に見せる相手</legend>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 13 }}>
                <label><input type="radio" name="reel-trial" checked={trial === ''} onChange={() => setTrial('')} /> 全員（通常のリール）</label>
                <label><input type="radio" name="reel-trial" checked={trial === 'SS_PERFORMANCE'} onChange={() => setTrial('SS_PERFORMANCE')} /> フォロワー以外（伸びたら自動で全員へ）</label>
                <label><input type="radio" name="reel-trial" checked={trial === 'MANUAL'} onChange={() => setTrial('MANUAL')} /> フォロワー以外（全員への公開は手動）</label>
              </div>
              {trial && <p style={{ fontSize: 12, color: '#6B7280', marginTop: 8 }}>Instagramの「トライアルリール」として公開します。{trial === 'MANUAL' && '全員への公開はInstagramアプリで行います。'}アカウントでトライアルリールが使えない場合は投稿に失敗します。</p>}
            </fieldset>
          )}

          {postType !== 'story' && (
            <textarea
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder="キャプション(ハッシュタグ可)"
              rows={4}
              style={{ width: '100%', border: '1px solid #D1D5DB', borderRadius: 8, padding: 10, fontSize: 14, marginTop: 8 }}
            />
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 12 }}>
            <label style={{ fontSize: 14 }}>
              <input type="radio" checked={mode === 'now'} onChange={() => setMode('now')} /> 今すぐ投稿
            </label>
            <label style={{ fontSize: 14 }}>
              <input type="radio" checked={mode === 'schedule'} onChange={() => setMode('schedule')} /> 日時指定
            </label>
            {mode === 'schedule' && (
              <input
                type="datetime-local"
                value={scheduledAt}
                onChange={(e) => setScheduledAt(e.target.value)}
                style={{ border: '1px solid #D1D5DB', borderRadius: 8, padding: 6 }}
              />
            )}
          </div>
          {mode === 'schedule' && (
            <p style={{ fontSize: 12, color: '#9CA3AF', marginTop: 4 }}>
              ※ 公開は指定時刻から最大5分ずれます(5分毎のバッチ処理)
            </p>
          )}

          {formError && <p style={{ color: '#B91C1C', fontSize: 13, marginTop: 8 }}>{formError}</p>}

          <button
            onClick={() => void submit()}
            disabled={submitting || uploading || coverUploading}
            style={{ marginTop: 16, padding: '10px 24px', borderRadius: 8, border: 'none', background: '#E1306C', color: 'white', fontWeight: 600, cursor: 'pointer', opacity: submitting ? 0.6 : 1 }}
          >
            {submitting ? '送信中…' : mode === 'now' ? '投稿する' : '予約する'}
          </button>
        </section>

        {/* ─── 投稿一覧 ─── */}
        <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>投稿一覧</h2>
        {error && <p style={{ color: '#B91C1C', fontSize: 13 }}>{error}</p>}
        {loading ? (
          <p>読み込み中…</p>
        ) : posts.length === 0 ? (
          <p style={{ color: '#6B7280', fontSize: 14 }}>投稿はまだありません</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {posts.map((post) => {
              const badge = STATUS_BADGES[post.status] ?? STATUS_BADGES.canceled
              return (
                <div key={post.id} style={{ border: '1px solid #E5E7EB', borderRadius: 12, padding: 16, display: 'flex', gap: 16, alignItems: 'flex-start' }}>
                  {post.media[0] && (post.media[0].type === 'image' || post.media[0].coverUrl) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={post.media[0].coverUrl || post.media[0].url} alt="" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 8, flexShrink: 0 }} />
                  ) : (
                    <div style={{ width: 72, height: 72, borderRadius: 8, background: '#F3F4F6', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 24, flexShrink: 0 }}>🎬</div>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 }}>
                      <span style={{ fontSize: 12, padding: '2px 10px', borderRadius: 10, background: badge.bg, color: badge.fg, fontWeight: 600 }}>{badge.label}</span>
                      <span style={{ fontSize: 13, color: '#374151' }}>{TYPE_LABELS[post.postType]}</span>
                      {post.postType === 'carousel' && (
                        <span style={{ fontSize: 12, color: '#9CA3AF' }}>{post.media.length}枚</span>
                      )}
                    </div>
                    {post.postType === 'reel' && (
                      <p style={{ fontSize: 12, color: '#6B7280', margin: '4px 0' }}>
                        {post.media[0]?.coverUrl ? '表紙: アップロード画像' : post.media[0]?.thumbOffset !== undefined ? `表紙: 動画の${post.media[0].thumbOffset / 1000}秒` : '表紙: 自動'}
                        {post.media[0]?.trialGraduation && ` / トライアル（${post.media[0].trialGraduation === 'MANUAL' ? '手動で全員へ' : '伸びたら自動で全員へ'}）`}
                      </p>
                    )}
                    {post.caption && (
                      <p style={{ fontSize: 13, color: '#4B5563', margin: '4px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{post.caption}</p>
                    )}
                    <p style={{ fontSize: 12, color: '#9CA3AF', margin: 0 }}>
                      {post.status === 'scheduled' ? `予約: ${post.scheduledAt}` : `更新: ${post.updatedAt}`}
                      {post.publishedMediaId && ` / media_id: ${post.publishedMediaId}`}
                    </p>
                    {post.error && (
                      <p style={{ fontSize: 12, color: post.status === 'published' ? '#6B7280' : '#B91C1C', marginTop: 4 }}>{post.error}</p>
                    )}
                  </div>
                  {post.status === 'scheduled' && (
                    <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                      <button onClick={() => void publishNow(post.id)} style={{ fontSize: 12, padding: '6px 12px', borderRadius: 8, border: '1px solid #E1306C', background: 'white', color: '#E1306C', cursor: 'pointer' }}>今すぐ公開</button>
                      <button onClick={() => void cancel(post.id)} style={{ fontSize: 12, padding: '6px 12px', borderRadius: 8, border: '1px solid #D1D5DB', background: 'white', color: '#6B7280', cursor: 'pointer' }}>キャンセル</button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
