import { afterEach, describe, expect, it, vi } from 'vitest';
import { testDatabase } from '../../test-utils/d1.js';
import { readResumeCount, setOutboundPaused } from '../human-touch.js';

const databases: Array<{ close(): void }> = [];
afterEach(() => {
    for (const db of databases.splice(0)) db.close();
});

/** Stop switch keeps every batch sender idle; work resumes after unpausing. */
describe('outbound stop switch (U22) — batch processors', () => {
    it('holds broadcasts while paused and resumes them after unpausing', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO broadcasts(id,name,message_type,body,account_id) VALUES(1,'Test','text','{"text":"hello"}','a')`);
        sqlite.prepare('INSERT INTO followers(id,igsid,account_id,last_inbound_at) VALUES(1,?,?,?)').run('u1', 'a', new Date().toISOString());
        const client = { sendText: vi.fn(async () => ({ message_id: 'm' })) };
        await setOutboundPaused(db, true);
        const { processBroadcastSend } = await import('../broadcast.js');
        await processBroadcastSend(db, client as any, 1, undefined, 'a');
        expect(client.sendText).not.toHaveBeenCalled();
        expect(sqlite.prepare('SELECT status FROM broadcasts').get()).toMatchObject({ status: 'draft' });

        await setOutboundPaused(db, false);
        await processBroadcastSend(db, client as any, 1, undefined, 'a');
        expect(client.sendText).toHaveBeenCalledOnce();
    });

    it('holds comment-rule jobs while paused and resumes them after unpausing', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id) VALUES(1,'u1','a')`);
        sqlite.prepare('UPDATE followers SET last_inbound_at=?').run(new Date().toISOString());
        const { enqueueCommentRuleJob } = await import('../comment-rule-jobs.js');
        await enqueueCommentRuleJob(db, { accountId: 'a', ruleId: 'r1', commentId: 'c1', followerId: 1, messageType: 'text', body: '{"text":"hi"}', replyText: null, delaySeconds: 0 });
        const client = {
            sendPrivateReply: vi.fn(async () => ({ message_id: 'm' })),
            getCommentTimestamp: vi.fn(async () => new Date(Date.now() - 1000).toISOString()),
        };
        await setOutboundPaused(db, true);
        const { processCommentRuleJobs } = await import('../comment-rule-jobs.js');
        await processCommentRuleJobs(db, client as any, 'a');
        expect(client.sendPrivateReply).not.toHaveBeenCalled();
        expect(sqlite.prepare('SELECT status FROM comment_rule_jobs').get()).toMatchObject({ status: 'pending' });

        await setOutboundPaused(db, false);
        await processCommentRuleJobs(db, client as any, 'a');
        expect(client.sendPrivateReply).toHaveBeenCalledOnce();
    });

    it('holds scenario steps while paused and resumes them after unpausing', async () => {
        // Freeze inside the 9-23 JST delivery window so the resume send runs.
        vi.useFakeTimers();
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 15, 3, 0, 0))); // 12:00 JST
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        const due = new Date().toISOString();
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id) VALUES(1,'u1','a')`);
        sqlite.prepare('UPDATE followers SET last_inbound_at=?').run(due);
        sqlite.exec(`INSERT INTO scenarios(id,name,trigger_type,account_id) VALUES(1,'Test','manual','a');
        INSERT INTO scenario_steps(scenario_id,step_order,delay_minutes,message_type,body) VALUES(1,1,0,'text','{"text":"One step"}')`);
        sqlite.prepare('INSERT INTO follower_scenarios(id,follower_id,scenario_id,next_step_at) VALUES(1,1,1,?)').run(due);
        const client = { sendText: vi.fn(async () => ({ message_id: 'm' })) };
        await setOutboundPaused(db, true);
        const { processStepDeliveries } = await import('../step-delivery.js');
        await processStepDeliveries(db, client as any, undefined, 'a');
        expect(client.sendText).not.toHaveBeenCalled();
        expect(sqlite.prepare('SELECT status,next_step_at FROM follower_scenarios').get()).toMatchObject({ status: 'active' });

        await setOutboundPaused(db, false);
        await processStepDeliveries(db, client as any, undefined, 'a');
        expect(client.sendText).toHaveBeenCalledOnce();
        vi.useRealTimers();
    });

    it('keeps receiving while paused and never replays received events as sends after unpausing', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id,last_inbound_at) VALUES(1,'u1','a','2020-01-01');
        INSERT INTO scenarios(id,name,trigger_type,trigger_keyword,is_active,account_id) VALUES(1,'KW','dm_keyword','hello',1,'a');
        INSERT INTO scenario_steps(scenario_id,step_order,delay_minutes,message_type,body) VALUES(1,1,0,'text','{"text":"auto"}')`);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: Date.now(), message: { mid: 'mid-1', text: 'hello' } } }]);
        const client = { sendText: vi.fn(async () => ({ message_id: 'm' })), getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        await setOutboundPaused(db, true);
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        // received and recorded while paused, but nothing sent and no scenario started
        expect(sqlite.prepare('SELECT status FROM webhook_events').get()).toMatchObject({ status: 'completed' });
        expect(sqlite.prepare("SELECT COUNT(*) n FROM messages_log WHERE direction='in'").get()).toMatchObject({ n: 1 });
        expect(sqlite.prepare('SELECT COUNT(*) n FROM follower_scenarios').get()).toMatchObject({ n: 0 });
        expect(client.sendText).not.toHaveBeenCalled();

        await setOutboundPaused(db, false);
        await processQueuedWebhooks(db, client as any, account as any);
        expect(client.sendText).not.toHaveBeenCalled();
        expect(sqlite.prepare('SELECT COUNT(*) n FROM follower_scenarios').get()).toMatchObject({ n: 0 });
    });

    it('records a CONNECT: link while paused but drops the confirmation DM for good', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id,last_inbound_at) VALUES(1,'u1','a','2020-01-01')`);
        sqlite.prepare("INSERT INTO tracked_links(name,ref_code,destination_url) VALUES('l','tok','https://x.example/?uid=line-1')").run();
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: Date.now(), message: { mid: 'mid-c', text: 'CONNECT:tok' } } }]);
        const client = { sendText: vi.fn(async () => ({ message_id: 'm' })), getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        await setOutboundPaused(db, true);
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        expect(sqlite.prepare('SELECT external_user_id FROM followers').get()).toMatchObject({ external_user_id: 'line-1' });
        expect(client.sendText).not.toHaveBeenCalled();
        await setOutboundPaused(db, false);
        await processQueuedWebhooks(db, client as any, account as any);
        expect(client.sendText).not.toHaveBeenCalled();
    });

    it('never sends for events received while paused but drained after unpausing, and records them', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id,last_inbound_at) VALUES(1,'u1','a','2020-01-01');
        INSERT INTO comment_rules(name,keyword,match_type,response_type,response_body,account_id) VALUES('r','guide','contains','text','{"text":"auto"}','a');
        INSERT INTO scenarios(id,name,trigger_type,trigger_keyword,is_active,account_id) VALUES(1,'KW','dm_keyword','hello',1,'a');
        INSERT INTO scenario_steps(scenario_id,step_order,delay_minutes,message_type,body) VALUES(1,1,0,'text','{"text":"auto"}')`);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await setOutboundPaused(db, true);
        await queueWebhookEvents(db, 'a', [
            { kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: Date.now(), message: { mid: 'mid-2', text: 'hello' } } },
            { kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: Date.now(), postback: { mid: 'mid-p', title: 'check', payload: 'x' } } },
            { kind: 'comments', value: { id: 'c1', text: 'guide please', from: { id: 'u1', username: 'u1' }, media: { id: 'post' } } },
        ]);
        await setOutboundPaused(db, false);
        const client = { sendText: vi.fn(async () => ({ message_id: 'm' })), getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);

        expect(sqlite.prepare("SELECT COUNT(*) n FROM webhook_events WHERE status='completed'").get()).toMatchObject({ n: 3 });
        expect(client.sendText).not.toHaveBeenCalled();
        expect(sqlite.prepare('SELECT COUNT(*) n FROM follower_scenarios').get()).toMatchObject({ n: 0 });
        expect(sqlite.prepare('SELECT COUNT(*) n FROM comment_rule_jobs').get()).toMatchObject({ n: 0 });
        const bodies = sqlite.prepare("SELECT body FROM messages_log WHERE direction='in'").all().map((row: any) => row.body).join('\n');
        expect(bodies).toContain('hello');
        expect(bodies).toContain('[ボタン] check');
        expect(bodies).toContain('guide please');
    });

    it('does not enqueue a comment reply when the switch is turned on while the comment is being processed', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO comment_rules(name,keyword,match_type,response_type,response_body,account_id) VALUES('r','guide','contains','text','{"text":"auto"}','a')`);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide', from: { id: 'u1', username: 'u1' }, media: { id: 'post' } } }]);
        // flip the switch mid-handler: right after the follower row is looked up
        const flipping = { ...db, prepare: (sql: string) => {
            if (sql.includes('INSERT INTO followers')) sqlite.exec("INSERT INTO integration_settings(key,value) VALUES('outbound_paused','1')");
            return db.prepare(sql);
        }, batch: db.batch.bind(db) } as unknown as D1Database;
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(flipping, {} as any, account as any);
        expect(sqlite.prepare("SELECT value FROM integration_settings WHERE key='outbound_paused'").get()).toMatchObject({ value: '1' });
        expect(sqlite.prepare('SELECT COUNT(*) n FROM comment_rule_jobs').get()).toMatchObject({ n: 0 });
        expect(sqlite.prepare("SELECT COUNT(*) n FROM messages_log WHERE direction='in'").get()).toMatchObject({ n: 1 });
    });

    it('records a CONNECT: link even when the messaging window has already expired', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id,last_inbound_at) VALUES(1,'u1','a','2020-01-01')`);
        sqlite.prepare("INSERT INTO tracked_links(name,ref_code,destination_url) VALUES('l','tok','https://x.example/?uid=line-1')").run();
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: Date.now() - 2 * 86_400_000, message: { mid: 'mid-old', text: 'CONNECT:tok' } } }]);
        const client = { sendText: vi.fn(async () => ({ message_id: 'm' })), getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        expect(sqlite.prepare('SELECT external_user_id FROM followers').get()).toMatchObject({ external_user_id: 'line-1' });
        expect(client.sendText).not.toHaveBeenCalled();
    });

    it('does not send for an unmarked backlog that is still queued when sending is resumed', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO comment_rules(name,keyword,match_type,response_type,response_body,account_id) VALUES('r','guide','contains','text','{"text":"auto"}','a')`);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        // queued without a marker, as an older worker version left it while paused
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide', from: { id: 'u1', username: 'u1' }, media: { id: 'post' } } }]);
        await setOutboundPaused(db, true);
        await setOutboundPaused(db, false);
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, {} as any, account as any);
        expect(sqlite.prepare('SELECT status FROM webhook_events').get()).toMatchObject({ status: 'completed' });
        expect(sqlite.prepare('SELECT COUNT(*) n FROM comment_rule_jobs').get()).toMatchObject({ n: 0 });
        expect(sqlite.prepare("SELECT COUNT(*) n FROM messages_log WHERE direction='in'").get()).toMatchObject({ n: 1 });
    });

    it('does not let a late CONNECT: replace an existing link', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01');
        INSERT INTO followers(id,igsid,account_id,last_inbound_at,external_user_id) VALUES(1,'u1','a','2020-01-01','line-new')`);
        sqlite.prepare("INSERT INTO tracked_links(name,ref_code,destination_url) VALUES('l','tok','https://x.example/?uid=line-old')").run();
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: Date.now() - 2 * 86_400_000, message: { mid: 'mid-old', text: 'CONNECT:tok' } } }]);
        const client = { getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        expect(sqlite.prepare('SELECT external_user_id FROM followers').get()).toMatchObject({ external_user_id: 'line-new' });
    });

    it('does not send when sending is resumed between the queue select and the claim', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        const { queueWebhookEvents, drainWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide' } }]);
        await setOutboundPaused(db, true);
        const resuming = { prepare: (sql: string) => {
            const statement = db.prepare(sql);
            if (!sql.startsWith("UPDATE webhook_events SET status='processing'")) return statement;
            return { bind: (...args: unknown[]) => ({ first: async () => {
                await setOutboundPaused(db, false);
                return statement.bind(...args).first();
            } }) };
        } } as unknown as D1Database;
        const payloads: string[] = [];
        await drainWebhookEvents(resuming, 'a', async (event) => { payloads.push(event.payload); });
        expect(payloads).toHaveLength(1);
        expect(JSON.parse(payloads[0])).toMatchObject({ _receivedWhilePaused: true });
    });

    it('holds a delivery that was still being queued across a pause and resume', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        let toggled = false;
        const toggling = { prepare: db.prepare.bind(db), batch: async (statements: D1PreparedStatement[]) => {
            if (toggled) return db.batch(statements);
            toggled = true;
            await setOutboundPaused(db, true);
            await setOutboundPaused(db, false);
            return db.batch(statements);
        } } as unknown as D1Database;
        await queueWebhookEvents(toggling, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide' } }]);
        const row = sqlite.prepare('SELECT payload FROM webhook_events').get() as { payload: string };
        expect(JSON.parse(row.payload)).toMatchObject({ _receivedWhilePaused: true });
    });

    it('does not mark events queued after sending has resumed', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        await setOutboundPaused(db, true);
        await setOutboundPaused(db, false);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide' } }]);
        const row = sqlite.prepare('SELECT payload FROM webhook_events').get() as { payload: string };
        expect(JSON.parse(row.payload)).not.toHaveProperty('_receivedWhilePaused');
    });

    it.each([
        ['keeps a newer CONNECT: link when an older held one is drained late', 60_000, 'line-new'],
        ['applies a held CONNECT: even when an ordinary newer DM was handled first', -60_000, 'line-held'],
    ])('%s', async (_name, linkOffset, expected) => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01')`);
        const sentAt = Date.now() - 120_000;
        sqlite.prepare("INSERT INTO followers(id,igsid,account_id,last_inbound_at,external_user_id,metadata) VALUES(1,'u1','a',?,'line-new',?)")
            .run(new Date().toISOString(), JSON.stringify({ connect_sent_at: sentAt + linkOffset }));
        sqlite.prepare("INSERT INTO tracked_links(name,ref_code,destination_url) VALUES('l','tok','https://x.example/?uid=line-held')").run();
        await setOutboundPaused(db, true);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: sentAt, message: { mid: 'mid-h', text: 'CONNECT:tok' } } }]);
        await setOutboundPaused(db, false);
        const client = { sendText: vi.fn(), getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        expect(sqlite.prepare('SELECT external_user_id FROM followers').get()).toMatchObject({ external_user_id: expected });
        expect(client.sendText).not.toHaveBeenCalled();
    });

    it('stays silent for an event claimed while paused even if sending resumes before it is handled', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        const { queueWebhookEvents, drainWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide' } }]);
        await setOutboundPaused(db, true);
        const payloads: string[] = [];
        await drainWebhookEvents(db, 'a', async (event) => {
            await setOutboundPaused(db, false);
            payloads.push(event.payload);
        });
        expect(payloads).toHaveLength(1);
        expect(JSON.parse(payloads[0])).toMatchObject({ _receivedWhilePaused: true });
    });

    it('holds a webhook received while paused even if sending resumes before it is queued', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        await setOutboundPaused(db, true);
        const resumeCount = await readResumeCount(db);
        await setOutboundPaused(db, false);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'guide' } }], resumeCount);
        const row = sqlite.prepare('SELECT payload FROM webhook_events').get() as { payload: string };
        expect(JSON.parse(row.payload)).toMatchObject({ _receivedWhilePaused: true });
    });

    it('applies a newer CONNECT: drained after the reply window expired, without a DM', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01')`);
        const sentAt = Date.now() - 2 * 86_400_000;
        sqlite.prepare("INSERT INTO followers(id,igsid,account_id,last_inbound_at,external_user_id,metadata) VALUES(1,'u1','a','2020-01-01','line-old',?)")
            .run(JSON.stringify({ connect_sent_at: sentAt - 60_000 }));
        sqlite.prepare("INSERT INTO tracked_links(name,ref_code,destination_url) VALUES('l','tok','https://x.example/?uid=line-new')").run();
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'messaging', value: { sender: { id: 'u1' }, timestamp: sentAt, message: { mid: 'mid-late', text: 'CONNECT:tok' } } }]);
        const client = { sendText: vi.fn(), getUserProfile: vi.fn(async () => ({ username: 'u1' })) };
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        expect(sqlite.prepare('SELECT external_user_id FROM followers').get()).toMatchObject({ external_user_id: 'line-new' });
        expect(client.sendText).not.toHaveBeenCalled();
    });

    it('keeps an auto-hidden comment received while paused in the conversation history', async () => {
        const { sqlite, db } = await testDatabase();
        databases.push(sqlite);
        sqlite.exec(`INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','111','test',1,'2026-01-01','2026-01-01')`);
        const { saveModerationSettings } = await import('../../lib/comment-moderation.js');
        await saveModerationSettings(db, 'a', { enabled: true, words: ['spam'], mediaIds: null });
        await setOutboundPaused(db, true);
        const { queueWebhookEvents } = await import('../webhook-queue.js');
        await queueWebhookEvents(db, 'a', [{ kind: 'comments', value: { id: 'c1', text: 'spam here', from: { id: 'u1', username: 'u1' }, media: { id: 'post' } } }]);
        const client = { hideComment: vi.fn(async () => ({})) };
        const { processQueuedWebhooks } = await import('../../routes/webhook.js');
        const account = sqlite.prepare("SELECT * FROM ig_accounts WHERE id='a'").get();
        await processQueuedWebhooks(db, client as any, account as any);
        expect(client.hideComment).toHaveBeenCalledOnce();
        expect(sqlite.prepare("SELECT COUNT(*) n FROM messages_log WHERE direction='in'").get()).toMatchObject({ n: 1 });
    });
});
