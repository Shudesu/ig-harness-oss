import { afterEach, expect, it, vi } from 'vitest';
import { InstagramClient } from './client.js';

afterEach(() => { vi.unstubAllGlobals(); });
const client = () => new InstagramClient({ accessToken: 't', igUserId: '1', timeoutMs: 5, retryTimeouts: false });

it('does not retry a timed-out read when retryTimeouts is false', async () => {
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))));
  vi.stubGlobal('fetch', fetch);
  await expect(client().getMe()).rejects.toMatchObject({ timedOut: true });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('still retries a quick transient error when retryTimeouts is false', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('{}', { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ user_id: '1' }), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await client().getMe();
  expect(fetch).toHaveBeenCalledTimes(2);
});
