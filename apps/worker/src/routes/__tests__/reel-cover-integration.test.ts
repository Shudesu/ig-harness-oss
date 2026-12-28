import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstagramClient } from '@ig-harness/ig-sdk';
import { getMediaPostById } from '@ig-harness/db';
import { processMediaPosts } from '../../services/media-publish.js';

vi.mock('../../lib/accounts.js', () => ({
  resolveAccount: vi.fn().mockResolvedValue({ id: 'a' }),
  getAccountClient: vi.fn(),
}));
import { mediaPosts } from '../media-posts.js';
import { gateFixture } from '../../test-utils/gate-fixture.js';

afterEach(() => vi.unstubAllGlobals());

describe('reel cover / trial: HTTP input → persisted JSON → cron → Meta request', () => {
  const cover = 'https://example.com/cover.jpg';
  it.each([
    { input: { cover_url: cover }, saved: { coverUrl: cover }, sent: { cover_url: cover } },
    { input: { thumb_offset: 0 }, saved: { thumbOffset: 0 }, sent: { thumb_offset: '0' } },
    {
      input: { trial_graduation: 'SS_PERFORMANCE', thumb_offset: 0 },
      saved: { trialGraduation: 'SS_PERFORMANCE', thumbOffset: 0 },
      sent: { trial_params: '{"graduation_strategy":"SS_PERFORMANCE"}', thumb_offset: '0' },
    },
  ])('keeps $input across scheduling and publishes exactly once', async ({ input, saved, sent }) => {
    const { sqlite, db } = await gateFixture();
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/content_publishing_limit')) return Response.json({ data: [{ quota_usage: 0 }] });
      if (parsed.pathname.endsWith('/media')) return Response.json({ id: 'container-1' });
      if (parsed.pathname.endsWith('/container-1')) return Response.json({ id: 'container-1', status_code: 'FINISHED' });
      if (parsed.pathname.endsWith('/media_publish')) return Response.json({ id: 'published-1' });
      throw new Error(`unexpected request ${parsed.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await mediaPosts.request('/api/media-posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          post_type: 'trial_graduation' in input ? 'trial_reel' : 'reel',
          media: [{ type: 'video', url: 'https://example.com/v.mp4', ...input }],
          scheduled_at: '2026-09-07T09:00:00+09:00',
        }),
      }, { DB: db });
      expect(res.status).toBe(201);
      const created = await res.json() as { data: { id: string } };
      expect(created.data).toMatchObject({ postType: 'reel', media: [saved] });
      const stored = await getMediaPostById(db, created.data.id);
      expect(JSON.parse(stored!.media)[0]).toMatchObject(saved);
      expect(fetchMock).not.toHaveBeenCalled();
      const client = new InstagramClient({ accessToken: 'test-token', igUserId: 'ig-1' });
      await processMediaPosts(db, client, 'a', '2026-09-07T09:05:00.000+09:00');
      const container = fetchMock.mock.calls.map(([url]) => new URL(url)).find((url) => url.pathname.endsWith('/media'))!;
      for (const [key, value] of Object.entries(sent)) expect(container.searchParams.get(key)).toBe(value);
      expect(container.searchParams.has('trial_params')).toBe('trial_params' in sent);
      expect((await getMediaPostById(db, created.data.id))?.status).toBe('published');
      await processMediaPosts(db, client, 'a', '2026-09-07T09:10:00.000+09:00');
      expect(fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/media_publish'))).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });

  it.each([
    { post_type: 'reel', trial_graduation: 'MANUAL' },
    { post_type: 'story', trial_graduation: 'MANUAL' },
    { post_type: 'trial_reel' },
    { post_type: 'trial_reel', trial_graduation: 'AUTO' },
    { post_type: 'trial_reel', trial_graduation: null },
  ])('rejects $post_type with trial_graduation=$trial_graduation without saving a post', async ({ post_type, ...option }) => {
    const { sqlite, db } = await gateFixture();
    try {
      const res = await mediaPosts.request('/api/media-posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ post_type, media: [{ type: 'video', url: 'https://example.com/v.mp4', ...option }] }),
      }, { DB: db });
      expect(res.status).toBe(400);
      expect(sqlite.prepare('SELECT count(*) AS n FROM media_posts').get()).toMatchObject({ n: 0 });
    } finally {
      sqlite.close();
    }
  });
});
