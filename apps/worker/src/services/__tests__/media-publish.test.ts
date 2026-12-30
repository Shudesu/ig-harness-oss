import { it, expect, vi } from 'vitest';
import { createMediaPost, getMediaPostById } from '@ig-harness/db';
import { InstagramApiError, InstagramTransportError } from '@ig-harness/ig-sdk';
import { processMediaPosts, kickImmediate } from '../media-publish.js';
import { gateFixture } from '../../test-utils/gate-fixture.js';
async function fixture(type: 'feed_image' | 'carousel' | 'reel' | 'story' = 'feed_image') {
    const f = await gateFixture();
    const media = type === 'carousel' ? [{ url: 'https://example.com/1.jpg', type: 'image' as const }, { url: 'https://example.com/2.mp4', type: 'video' as const }] : [{ url: 'https://example.com/1.jpg', type: 'image' as const }];
    const post = await createMediaPost(f.db, { accountId: 'a', postType: type, media, caption: 'Caption', scheduledAt: new Date(Date.now() - 1000).toISOString() });
    let next = 0;
    const client = { getPublishingLimit: vi.fn(async () => ({ quota_usage: 0, config: { quota_total: 100 } })), createMediaContainer: vi.fn(async (..._args: unknown[]) => ({ id: `container-${++next}` })), getContainerStatus: vi.fn(async (_id: string) => ({ status_code: 'FINISHED' })), publishMedia: vi.fn(async (_id: string) => ({ id: 'published-1' })), listRecentMedia: vi.fn(async (_limit?: number): Promise<{ media: any[]; hasMore: boolean }> => ({ media: [], hasMore: false })) };
    return { ...f, post, client, row: () => getMediaPostById(f.db, post.id) };
}
it('creates and publishes a ready image once', async () => { const f = await fixture(); try {
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenCalledOnce();
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect((await f.row())?.status).toBe('published');
}
finally {
    f.sqlite.close();
} });
it('waits for every carousel child before creating its parent', async () => { const f = await fixture('carousel'); try {
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'IN_PROGRESS' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenCalledTimes(2);
    expect((await f.row())?.child_creation_ids).toBe('["container-1","container-2"]');
    expect(f.client.publishMedia).not.toHaveBeenCalled();
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'FINISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenLastCalledWith({ mediaType: 'CAROUSEL', children: ['container-1', 'container-2'], caption: 'Caption' });
    expect(f.client.publishMedia).not.toHaveBeenCalled();
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
}
finally {
    f.sqlite.close();
} });
it('keeps an exhausted quota scheduled without creating containers', async () => { const f = await fixture(); try {
    f.client.getPublishingLimit.mockResolvedValue({ quota_usage: 100, config: { quota_total: 100 } });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).not.toHaveBeenCalled();
    expect((await f.row())?.status).toBe('scheduled');
}
finally {
    f.sqlite.close();
} });
it('leaves an IN_PROGRESS parent for a later tick', async () => { const f = await fixture(); try {
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'IN_PROGRESS' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).not.toHaveBeenCalled();
    expect((await f.row())?.status).toBe('processing');
}
finally {
    f.sqlite.close();
} });
it('fails terminal child errors without creating a parent', async () => { const f = await fixture('carousel'); try {
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'ERROR' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenCalledTimes(2);
    expect((await f.row())?.status).toBe('failed');
}
finally {
    f.sqlite.close();
} });
it('fails an expired parent without publishing', async () => { const f = await fixture(); try {
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'EXPIRED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).not.toHaveBeenCalled();
    expect((await f.row())?.error).toContain('EXPIRED');
}
finally {
    f.sqlite.close();
} });
it('recovers a PUBLISHED container without another publish request', async () => { const f = await fixture(); try {
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).not.toHaveBeenCalled();
    expect((await f.row())?.status).toBe('published');
}
finally {
    f.sqlite.close();
} });
it('never retries an ambiguous publication', async () => { const f = await fixture(); try {
    f.client.publishMedia.mockRejectedValue(new Error('network'));
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing' });
}
finally {
    f.sqlite.close();
} });
it('caps failures of read-only quota probes', async () => { const f = await fixture(); try {
    f.client.getPublishingLimit.mockRejectedValue(new Error('offline'));
    for (let i = 0; i < 3; i++)
        await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', attempt_count: 3 });
    expect(f.client.createMediaContainer).not.toHaveBeenCalled();
}
finally {
    f.sqlite.close();
} });
it('surfaces typed publishing permission errors', async () => { const f = await fixture(); try {
    f.client.createMediaContainer.mockRejectedValue(new InstagramApiError('denied', 403, 10));
    await processMediaPosts(f.db, f.client as any, 'a');
    expect((await f.row())?.error).toContain('instagram_business_content_publish');
    expect((await f.row())?.phase).toBe('rejected');
}
finally {
    f.sqlite.close();
} });
it('claims concurrent ticks so each child/parent/publication happens once', async () => { const f = await fixture('carousel'); try {
    await Promise.all([processMediaPosts(f.db, f.client as any, 'a'), processMediaPosts(f.db, f.client as any, 'a')]);
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenCalledTimes(3);
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
}
finally {
    f.sqlite.close();
} });
it('immediate kicks do not replay already published posts', async () => { const f = await fixture(); try {
    await kickImmediate(f.db, f.client as any, f.post.id);
    await kickImmediate(f.db, f.client as any, f.post.id);
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
}
finally {
    f.sqlite.close();
} });
it('does not leave an incomplete legacy processing carousel spinning forever',async()=>{
 const f=await fixture('carousel');try{f.sqlite.exec("UPDATE media_posts SET status='processing',phase='pending',creation_id=NULL,child_creation_ids=NULL");await processMediaPosts(f.db,f.client as any,'a');expect((await f.row())?.status).toBe('failed');expect(f.client.createMediaContainer).not.toHaveBeenCalled();}finally{f.sqlite.close();}
});


it.each([{ coverUrl: 'https://example.com/cover.jpg' }, { thumbOffset: 0 }, { thumbOffset: 1250 }])('preserves persisted reel options during scheduled publishing: %j', async (options) => {
  const f = await fixture('reel');
  try {
    f.sqlite.prepare('UPDATE media_posts SET media=?').run(JSON.stringify([{ url: 'https://example.com/v.mp4', type: 'video', ...options }]));
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenCalledWith(expect.objectContaining({ mediaType: 'REELS', ...options }));
    expect((await f.row())?.status).toBe('published');
  } finally { f.sqlite.close(); }
});
it('keeps the cover for immediate publication and never retries an unknown creation without it', async () => {
  const f = await fixture('reel');
  try {
    const coverUrl = 'https://example.com/cover.jpg';
    f.sqlite.prepare('UPDATE media_posts SET media=?').run(JSON.stringify([{ url: 'https://example.com/v.mp4', type: 'video', coverUrl }]));
    f.client.createMediaContainer.mockRejectedValueOnce(new Error('network disconnected'));
    await kickImmediate(f.db, f.client as any, f.post.id);
    await kickImmediate(f.db, f.client as any, f.post.id);
    expect(f.client.createMediaContainer).toHaveBeenCalledOnce();
    expect(f.client.createMediaContainer).toHaveBeenCalledWith(expect.objectContaining({ coverUrl }));
    expect(f.client.publishMedia).not.toHaveBeenCalled();
    expect((await f.row())?.phase).toBe('uncertain');
  } finally { f.sqlite.close(); }
});

const listed = (id: string, over: Record<string, unknown> = {}) => ({ id, caption: 'Caption', media_type: 'VIDEO', media_product_type: 'REELS', timestamp: new Date(Date.now() + 2000).toISOString().replace('.000Z', '+0000').replace(/\.\d{3}Z$/, '+0000'), ...over });
const publishWindowPassed = (f: { sqlite: { prepare(sql: string): { run(...args: unknown[]): unknown } } }) => f.sqlite.prepare('UPDATE media_posts SET phase_started_at=?').run(new Date(Date.now() - 16 * 60000).toISOString());
it.each([
  ['a timeout', new InstagramTransportError(true)],
  ['a dropped connection', new InstagramTransportError(false)],
  ['a 5xx answer', new InstagramApiError('upstream', 502)],
])('re-reads the same container after %s on publish and records it as published', async (_name, failure) => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(failure);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', creation_id: 'container-1' });
    expect((await f.row())?.error).toContain('確認中');
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', phase: 'published', published_media_id: null });
    expect(f.client.getContainerStatus).toHaveBeenLastCalledWith('container-1');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect(f.client.createMediaContainer).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('records a timed-out publish in the same run only when the post itself is already listed', async () => {
  const f = await fixture();
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    f.client.getContainerStatus.mockResolvedValueOnce({ status_code: 'FINISHED' }).mockResolvedValue({ status_code: 'PUBLISHED' });
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1', { media_type: 'IMAGE', media_product_type: 'FEED' })], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', phase: 'published', published_media_id: 'media-1' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('fails a timed-out publish as unconfirmed only after the confirmation window, without publishing again', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing' });
    publishWindowPassed(f);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', phase: 'uncertain', error: 'publication_unconfirmed: inspect Instagram before creating another post [reason: timeout]' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('still records a late PUBLISHED container when the window has passed', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    publishWindowPassed(f);
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect((await f.row())?.status).toBe('published');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('keeps waiting through failed status reads, then fails as unconfirmed rather than as a read error', async () => {
  const f = await fixture();
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.getContainerStatus.mockRejectedValue(new Error('offline'));
    for (let i = 0; i < 4; i++) await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing' });
    publishWindowPassed(f);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', phase: 'uncertain' });
    expect((await f.row())?.error).toContain('publication_unconfirmed');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('confirms a timed-out carousel publish from its parent container without publishing twice', async () => {
  const f = await fixture('carousel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    for (let i = 0; i < 4; i++) await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', creation_id: 'container-3' });
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect((await f.row())?.status).toBe('published');
    expect(f.client.getContainerStatus).toHaveBeenLastCalledWith('container-3');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect(f.client.createMediaContainer).toHaveBeenCalledTimes(3);
  } finally { f.sqlite.close(); }
});
it('fails an unconfirmed carousel publish after the window without publishing twice', async () => {
  const f = await fixture('carousel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    for (let i = 0; i < 4; i++) await processMediaPosts(f.db, f.client as any, 'a');
    publishWindowPassed(f);
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', phase: 'uncertain' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('fails a publish that Instagram clearly refused right away', async () => {
  const f = await fixture();
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramApiError('bad', 400, 9007));
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', phase: 'rejected' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
const trialRefusal = 'The instagram account does not meet the trial reel follower requirement to create trial reels';
it('explains a refused trial reel and keeps what Instagram answered', async () => {
  const f = await fixture('reel');
  try {
    f.sqlite.prepare('UPDATE media_posts SET media=?').run(JSON.stringify([{ url: 'https://example.com/v.mp4', type: 'video', trialGraduation: 'MANUAL' }]));
    f.client.createMediaContainer.mockRejectedValue(new InstagramApiError('denied', 400, 10, 2207099, undefined, trialRefusal));
    await processMediaPosts(f.db, f.client as any, 'a');
    const row = await f.row();
    expect(row).toMatchObject({ status: 'failed', phase: 'rejected' });
    expect(row?.error).toContain('トライアルリールがまだ使えない可能性があります');
    expect(row?.error).toContain('普通のリールなら投稿できる場合があります');
    expect(row?.error).toContain(`[Instagram: HTTP 400, code 10, subcode 2207099, "${trialRefusal}"]`);
    expect(row?.error).not.toContain('instagram_business_content_publish');
    expect(f.client.publishMedia).not.toHaveBeenCalled();
  } finally { f.sqlite.close(); }
});
it('does not blame trial eligibility for an expired token or an unrelated refusal of a trial reel', async () => {
  for (const [error, text] of [[new InstagramApiError('expired', 400, 190), '再接続'], [new InstagramApiError('bad', 400, 100, undefined, undefined, 'Invalid parameter'), 'Instagram API 400 (code 100)']] as const) {
    const f = await fixture('reel');
    try {
      f.sqlite.prepare('UPDATE media_posts SET media=?').run(JSON.stringify([{ url: 'https://example.com/v.mp4', type: 'video', trialGraduation: 'SS_PERFORMANCE' }]));
      f.client.createMediaContainer.mockRejectedValue(error);
      await processMediaPosts(f.db, f.client as any, 'a');
      expect((await f.row())?.error).toContain(text);
      expect((await f.row())?.error).toContain('[Instagram: HTTP 400');
      expect((await f.row())?.error).not.toContain('トライアルリール');
    } finally { f.sqlite.close(); }
  }
});
it('keeps the permission text for a trial reel when Instagram does not name trial eligibility', async () => {
  const f = await fixture('reel');
  try {
    f.sqlite.prepare('UPDATE media_posts SET media=?').run(JSON.stringify([{ url: 'https://example.com/v.mp4', type: 'video', trialGraduation: 'MANUAL' }]));
    f.client.createMediaContainer.mockRejectedValue(new InstagramApiError('denied', 403, 200, undefined, undefined, 'Requires instagram_business_content_publish permission'));
    await processMediaPosts(f.db, f.client as any, 'a');
    const error = (await f.row())?.error;
    expect(error).toContain('権限エラー: instagram_business_content_publish とアクセスレベルを確認してください。');
    expect(error).toContain('満たしていない可能性もあります');
    expect(error).toContain('[Instagram: HTTP 403, code 200, "Requires instagram_business_content_publish permission"]');
  } finally { f.sqlite.close(); }
});
it('keeps the usual permission text for an ordinary reel', async () => {
  const f = await fixture('reel');
  try {
    f.client.createMediaContainer.mockRejectedValue(new InstagramApiError('denied', 403, 10, undefined, undefined, trialRefusal));
    await processMediaPosts(f.db, f.client as any, 'a');
    expect((await f.row())?.error).toBe('権限エラー: instagram_business_content_publish とアクセスレベルを確認してください。');
  } finally { f.sqlite.close(); }
});

// ── A publish whose answer never arrived: confirm from Instagram, record the post, never publish twice ──
it.each([
  ['a timeout', new InstagramTransportError(true), 'timeout'],
  ['an unreadable body', new InstagramTransportError(false, 'unreadable_body'), 'unreadable_body'],
  ['an answer without an id', new InstagramTransportError(false, 'missing_id'), 'missing_id'],
  ['a dropped connection', new InstagramTransportError(false), 'network'],
  ['a 503 answer', new InstagramApiError('upstream', 503), 'http_503'],
])('records the post id, publish time and cause on the next tick after %s', async (_name, failure, reason) => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(failure);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', attempt_count: 1 });
    expect((await f.row())?.error).toContain(`[reason: ${reason}]`);
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-9', { timestamp: '2099-01-02T03:04:05+0000' }), listed('older', { timestamp: '2020-01-01T00:00:00+0000' }), listed('other-caption', { caption: 'Something else' })], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    const row = await f.row();
    expect(row).toMatchObject({ status: 'published', phase: 'published', published_media_id: 'media-9' });
    expect(row?.error).toContain(`[reason: ${reason}]`);
    expect(row?.error).toContain('published_at=2099-01-02T03:04:05.000Z');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect(f.client.createMediaContainer).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('records the post from the list alone when the container cannot be read', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.getContainerStatus.mockRejectedValue(new Error('offline'));
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1')], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'media-1' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('really failed: a container ERROR after the publish request fails without another publish', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramApiError('upstream', 500));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'ERROR' });
    await processMediaPosts(f.db, f.client as any, 'a');
    const row = await f.row();
    expect(row).toMatchObject({ status: 'failed', phase: 'uncertain', published_media_id: null });
    expect(row?.error).toContain('container ERROR after the publish request');
    expect(row?.error).toContain('[reason: http_500]');
    expect(f.client.listRecentMedia).toHaveBeenCalledTimes(1);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('really failed: nothing on Instagram ends as unconfirmed after the window, with the cause kept', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramApiError('upstream', 502));
    await processMediaPosts(f.db, f.client as any, 'a');
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing' });
    publishWindowPassed(f);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', phase: 'uncertain', published_media_id: null, error: 'publication_unconfirmed: inspect Instagram before creating another post [reason: http_502]' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('does not pick between two posts with the same caption: unconfirmed when the container is not published', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('twin-1'), listed('twin-2')], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', published_media_id: null });
    publishWindowPassed(f);
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('twin-1', { timestamp: '2099-01-01T00:00:00+0000' }), listed('twin-2', { timestamp: '2099-01-01T00:00:01+0000' })], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'failed', phase: 'uncertain', published_media_id: null, error: 'publication_unconfirmed: inspect Instagram before creating another post [reason: timeout; candidates=2]' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('does not pick between two posts with the same caption: published without an id when the container says so', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('twin-1'), listed('twin-2')], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    const row = await f.row();
    expect(row).toMatchObject({ status: 'published', published_media_id: null });
    expect(row?.error).toContain('candidates=2');
  } finally { f.sqlite.close(); }
});
it('never takes a post another record owns, or one another unresolved record could own', async () => {
  const f = await fixture('reel');
  try {
    const twin = await createMediaPost(f.db, { accountId: 'a', postType: 'reel', media: [{ url: 'https://example.com/2.mp4', type: 'video' }], caption: 'Caption', scheduledAt: new Date(Date.now() + 3600_000).toISOString() });
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    // The only listed post already belongs to the other record.
    f.sqlite.prepare("UPDATE media_posts SET status='published',phase='published',published_media_id='media-1' WHERE id=?").run(twin.id);
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1')], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', published_media_id: null });
    // The other record's own publish is unresolved too: the single post could be either one's.
    f.sqlite.prepare("UPDATE media_posts SET status='failed',phase='uncertain',published_media_id=NULL,phase_started_at=?,error='publication_unconfirmed: inspect Instagram before creating another post' WHERE id=?").run(new Date().toISOString(), twin.id);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', published_media_id: null });
    // A record that failed before any publish request cannot own a post, so the match is this one's.
    f.sqlite.prepare("UPDATE media_posts SET error='creation_unconfirmed: inspect Instagram before creating another post' WHERE id=?").run(twin.id);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'media-1' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('overlapping ticks after a lost answer read only, and settle the record once', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1')], hasMore: false });
    await Promise.all([processMediaPosts(f.db, f.client as any, 'a'), processMediaPosts(f.db, f.client as any, 'a'), processMediaPosts(f.db, f.client as any, 'a')]);
    const row = await f.row();
    expect(row).toMatchObject({ status: 'published', published_media_id: 'media-1', attempt_count: 1 });
    // A run that decided late on stale data must not overwrite the settled record.
    f.client.listRecentMedia.mockResolvedValue({ media: [], hasMore: false });
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'ERROR' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'media-1', updated_at: row!.updated_at });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect(f.client.createMediaContainer).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('a tick that overlaps a publish still in flight neither publishes nor fails it, and the real answer wins', async () => {
  const f = await fixture('reel');
  try {
    let answer!: (value: { id: string }) => void;
    f.client.publishMedia.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const first = processMediaPosts(f.db, f.client as any, 'a');
    await vi.waitFor(() => expect(f.client.publishMedia).toHaveBeenCalledOnce());
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', error: null });
    answer({ id: 'media-real' });
    await first;
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'media-real', error: null });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('a row cut off mid-publish (no cause saved) is confirmed read-only and marked interrupted', async () => {
  const f = await fixture('reel');
  try {
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'IN_PROGRESS' });
    await processMediaPosts(f.db, f.client as any, 'a');
    f.sqlite.prepare("UPDATE media_posts SET phase='publishing',phase_started_at=? WHERE id=?").run(new Date().toISOString(), f.post.id);
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'FINISHED' });
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1')], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    const row = await f.row();
    expect(row).toMatchObject({ status: 'published', published_media_id: 'media-1' });
    expect(row?.error).toContain('[reason: interrupted]');
    expect(f.client.publishMedia).not.toHaveBeenCalled();
  } finally { f.sqlite.close(); }
});
it.each([
  ['feed_image', { media_type: 'IMAGE', media_product_type: 'FEED' }, 1],
  ['carousel', { media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED' }, 3],
  ['reel', { media_type: 'VIDEO', media_product_type: 'REELS' }, 1],
] as const)('%s: matches only its own kind of post', async (type, kind, containers) => {
  const f = await fixture(type);
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    for (let i = 0; i < 4; i++) await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing' });
    const wrong = type === 'reel' ? { media_type: 'IMAGE', media_product_type: 'FEED' } : { media_type: 'VIDEO', media_product_type: 'REELS' };
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('wrong-kind', wrong), listed('right-kind', kind)], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'right-kind' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
    expect(f.client.createMediaContainer).toHaveBeenCalledTimes(containers);
  } finally { f.sqlite.close(); }
});
it('trial reel: a lost answer is confirmed the same way, without publishing again', async () => {
  const f = await fixture('reel');
  try {
    f.sqlite.prepare('UPDATE media_posts SET media=?').run(JSON.stringify([{ url: 'https://example.com/1.mp4', type: 'video', trialGraduation: 'MANUAL' }]));
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(f.client.createMediaContainer).toHaveBeenCalledWith(expect.objectContaining({ mediaType: 'REELS', trialGraduation: 'MANUAL' }));
    // Not listed among the account's posts: the container alone still confirms it, without an id.
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: null });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('story: confirmed from its container only, never matched against the post list', async () => {
  const f = await fixture('story');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('not-a-story', { caption: undefined, media_type: 'IMAGE', media_product_type: 'FEED' })], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing' });
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: null });
    expect(f.client.listRecentMedia).not.toHaveBeenCalled();
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('does not record a post id that another record took in the meantime', async () => {
  const f = await fixture('reel');
  try {
    const twin = await createMediaPost(f.db, { accountId: 'a', postType: 'reel', media: [{ url: 'https://example.com/2.mp4', type: 'video' }], caption: 'Caption', scheduledAt: new Date(Date.now() + 3600_000).toISOString() });
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    // The other record gets the id after this run has read the list and the ownership rows.
    f.client.listRecentMedia.mockImplementation(async () => ({ media: [listed('media-1')], hasMore: false }));
    const all = f.db.prepare.bind(f.db);
    vi.spyOn(f.db, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith("UPDATE media_posts SET status=?") && sql.includes('NOT EXISTS'))
        f.sqlite.prepare("UPDATE media_posts SET status='published',phase='published',published_media_id='media-1' WHERE id=?").run(twin.id);
      return all(sql);
    });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', published_media_id: null });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('does not call a match unique when the post list may continue on another page', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    // Instagram may cut a page short and still have more.
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1')], hasMore: true });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', published_media_id: null });
    // A page reaching back before the request covers the whole window, whatever follows it.
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1'), listed('old', { timestamp: '2020-01-01T00:00:00+0000' })], hasMore: true });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'media-1' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('never takes a same-caption post that already existed before the publish request', async () => {
  const f = await fixture('reel');
  try {
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('earlier', { timestamp: new Date(Date.now() - 30_000).toISOString() })], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', published_media_id: null });
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: null });
  } finally { f.sqlite.close(); }
});
it('a post without a caption is confirmed only when its container says PUBLISHED', async () => {
  const f = await fixture('reel');
  try {
    f.sqlite.prepare('UPDATE media_posts SET caption=NULL').run();
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('no-caption', { caption: undefined })], hasMore: false });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'processing', phase: 'publishing', published_media_id: null });
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'no-caption' });
    expect(f.client.publishMedia).toHaveBeenCalledOnce();
  } finally { f.sqlite.close(); }
});
it('a same-caption record whose publish began after the post existed is not a possible owner', async () => {
  const f = await fixture('reel');
  try {
    const twin = await createMediaPost(f.db, { accountId: 'a', postType: 'reel', media: [{ url: 'https://example.com/2.mp4', type: 'video' }], caption: 'Caption', scheduledAt: new Date(Date.now() + 3600_000).toISOString() });
    f.client.publishMedia.mockRejectedValue(new InstagramTransportError(true));
    await processMediaPosts(f.db, f.client as any, 'a');
    f.client.getContainerStatus.mockResolvedValue({ status_code: 'PUBLISHED' });
    f.client.listRecentMedia.mockResolvedValue({ media: [listed('media-1')], hasMore: false });
    const later = (ms: number) => f.sqlite.prepare("UPDATE media_posts SET status='failed',phase='uncertain',phase_started_at=?,error='publication_unconfirmed: inspect Instagram before creating another post' WHERE id=?").run(new Date(Date.now() + ms).toISOString(), twin.id);
    later(4 * 60000);
    await processMediaPosts(f.db, f.client as any, 'a');
    expect(await f.row()).toMatchObject({ status: 'published', published_media_id: 'media-1' });
  } finally { f.sqlite.close(); }
});
