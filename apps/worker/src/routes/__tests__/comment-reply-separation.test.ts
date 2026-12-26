import { describe, expect, it } from 'vitest';
import { handleCommentEvent } from '../webhook.js';
import { gateFixture } from '../../test-utils/gate-fixture.js';

// Issue #15: reply_text is the public reply, response_body is the DM.
async function runRule(replyText: string | null) {
    const f = await gateFixture();
    f.sqlite.prepare("INSERT INTO comment_rules(name,keyword,match_type,response_type,response_body,reply_text,account_id) VALUES('r','price','contains','text',?,?,'a')")
        .run(JSON.stringify({ text: 'Private offer for {{username}}' }), replyText);
    await handleCommentEvent(f.db, f.client as any, {
        id: 'comment-1',
        text: 'PRICE please',
        from: { id: 'user-1', username: 'person' },
        media: { id: 'media-1' },
        created_time: new Date(Date.now() - 1000).toISOString(),
    }, '111', undefined, undefined, 'a');
    const job = f.sqlite.prepare('SELECT body,reply_text FROM comment_rule_jobs').get() as { body: string; reply_text: string | null };
    f.sqlite.close();
    return { dm: JSON.parse(job.body), publicReply: job.reply_text };
}

describe('comment rule webhook: public reply / DM separation', () => {
    it('queues reply_text as the public reply and response_body as the DM', async () => {
        expect(await runRule('@{{username}} public acknowledgement')).toEqual({
            dm: { text: 'Private offer for person' },
            publicReply: '@person public acknowledgement',
        });
    });

    it('queues no public reply when it is blank', async () => {
        expect((await runRule('')).publicReply).toBeNull();
    });

    it('keeps the default public reply for existing NULL rows', async () => {
        const { publicReply } = await runRule(null);
        expect(publicReply).toContain('@person');
        expect(publicReply).not.toContain('Private offer');
    });
});
