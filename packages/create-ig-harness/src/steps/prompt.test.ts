import * as p from '@clack/prompts';
import { expect, it, vi } from 'vitest';
import { validateInstagramToken } from './instagram-api.js';
import { promptMetaCredentials } from './prompt.js';

vi.mock('@clack/prompts');
vi.mock('./instagram-api.js');

it('identifies the Instagram Login secret and warns about the Basic settings secret', async () => {
  const instagramSecret = 'test-instagram-secret';
  const accessToken = 'test-instagram-access-token';
  vi.mocked(p.password).mockResolvedValueOnce(instagramSecret).mockResolvedValueOnce(accessToken);
  vi.mocked(p.text).mockResolvedValueOnce('test-verify-token');
  vi.mocked(validateInstagramToken).mockResolvedValueOnce({ userId: '123', username: 'test' });

  const credentials = await promptMetaCredentials();

  expect(p.log.info).toHaveBeenCalledWith(
    expect.stringContaining('ユースケース → カスタマイズ → InstagramログインによるAPI設定'),
  );
  expect(p.password).toHaveBeenNthCalledWith(1, expect.objectContaining({
    message: expect.stringContaining('Instagram app secret（API設定画面の上部）'),
  }));
  expect(p.log.info).toHaveBeenCalledWith(
    expect.stringContaining('アプリの設定 → ベーシックの App Secret は使用しません'),
  );
  expect(credentials.metaAppSecret).toBe(instagramSecret);
});
