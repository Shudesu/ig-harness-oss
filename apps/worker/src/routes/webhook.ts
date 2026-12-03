import { readAppSecret, type CredentialEnv } from '../lib/credential-crypto.js';
import { messagingEligibility } from '../services/messaging-window.js';
import { armScheduler } from '../lib/scheduler-client.js';
import { beginActivity, endActivity } from '../lib/activity.js';
import { Hono } from 'hono';
import {
  InstagramClient,
  verifyWebhookSignature,
  verifyWebhookChallenge,
} from '@ig-harness/ig-sdk';
import type { WebhookPayload, MessagingEvent } from '@ig-harness/ig-sdk';
import {
  upsertFriend,
  getFriendByIgsid,
  getScenarios,
  enrollFriendInScenario,
  getScenarioSteps,
  logMessage,
} from '@ig-harness/db';
import { processSingleDelivery } from '../services/step-delivery.js';
import { handleFollowCheckPostback, triggerGateForComment, triggerGateForDmKeyword, triggerGateForStoryMention, resumeCommentGate } from '../services/engagement-gate.js';
import type { IgAccountRef } from '../services/line-cross-link.js';
import { listIgAccounts, getIgAccountById } from '@ig-harness/db';
import { ensureDefaultAccount, pickAccountForEntry, toIgAccountRef, getAccountClient } from '../lib/accounts.js';
import { recordWebhookReceived, recordSignatureFailure, recordSignatureSuccess } from '../lib/health.js';
import { queueWebhookEvents, drainWebhookEvents } from '../services/webhook-queue.js';
import { hideCommentIfModerated } from '../lib/comment-moderation.js';
import { enqueueCommentRuleJob, normalizeReplyMode, processCommentRuleJobs, resumeCommentJobs } from '../services/comment-rule-jobs.js';
import { forwardLinkedInstagramEngagement } from '../services/line-mileage.js';
import { isOutboundPaused, readResumeCount, RECEIVED_WHILE_PAUSED_KEY } from '../services/human-touch.js';
import type { IgAccount } from '@ig-harness/db';
import type { Env } from '../index.js';

export type PostbackPayload =
  | { kind: 'check_follow'; gateId: string; deliveryId: string }
  | { kind: 'unknown' };

export function parsePostbackPayload(raw: string): PostbackPayload {
  if (!raw) return { kind: 'unknown' };
  if (raw.startsWith('CHECK_FOLLOW:')) {
    const parts = raw.split(':');
    if (parts.length === 3 && parts[1] && parts[2]) {
      return { kind: 'check_follow', gateId: parts[1], deliveryId: parts[2] };
    }
  }
  return { kind: 'unknown' };
}

const webhook = new Hono<Env>();

/**
 * Estimate which accounts a webhook body belongs to, for the signature-failure
 * counter only. Reads nothing but `entry[].id` from the (unverified) body and
 * never throws — a malformed body simply yields no account ids.
 */
export function estimateAccountsForBody(rawBody: string, accounts: IgAccount[]): string[] {
  try {
    const parsed = JSON.parse(rawBody) as { object?: unknown; entry?: Array<{ id?: unknown }> };
    if (parsed?.object !== 'instagram' || !Array.isArray(parsed.entry)) return [];
    const ids = new Set<string>();
    for (const entry of parsed.entry) {
      if (typeof entry?.id !== 'string') continue;
      const account = pickAccountForEntry(accounts, entry.id);
      if (account) ids.add(account.id);
    }
    return [...ids];
  } catch {
    return [];
  }
}

// GET /webhook — Meta verification challenge
webhook.get('/webhook', async (c) => {
  const mode = c.req.query('hub.mode') ?? null;
  const token = c.req.query('hub.verify_token') ?? null;
  const challenge = c.req.query('hub.challenge') ?? null;

  // Accounts connected through a different Meta App carry their own verify
  // token — accept any known one so each App's webhook subscription succeeds.
  await ensureDefaultAccount(c.env, c.env.DB);
  const accounts = await listIgAccounts(c.env.DB);
  const expectedTokens = [c.env.IG_VERIFY_TOKEN, ...accounts.map((a) => a.verify_token)]
    .filter((t): t is string => !!t);
  for (const expected of expectedTokens) {
    const result = await verifyWebhookChallenge(mode, token, challenge, expected);
    if (result) {
      return c.text(result, 200);
    }
  }
  return c.json({ error: 'Verification failed' }, 403);
});

// POST /webhook — Instagram webhook events
webhook.post('/webhook', async (c) => {
  // Read first: the stop switch is judged from receipt, not from queue insert.
  const resumeCount = await readResumeCount(c.env.DB);
  const rawBody = await c.req.text();
  const signature = c.req.header('X-Hub-Signature-256') ?? '';
  const db = c.env.DB;

  // Verify signature — env App Secret first, then per-account secrets so
  // accounts connected through a different Meta App also validate.
  await ensureDefaultAccount(c.env, c.env.DB);
  const accounts = await listIgAccounts(c.env.DB);
  const secrets = [c.env.IG_APP_SECRET, ...await Promise.all(accounts.map((a) => readAppSecret(a, c.env)))]
    .filter((sec): sec is string => !!sec)
    .filter((sec, i, arr) => arr.indexOf(sec) === i);
  // Empty/missing header is immediately invalid — skip the secret loop.
  if (!signature) {
    c.executionCtx.waitUntil(recordSignatureFailure(db, estimateAccountsForBody(rawBody, accounts)).catch(() => {}));
    return c.json({ error: 'invalid signature' }, 403);
  }

  let valid = false;
  let matchedSecret = '';
  for (const secret of secrets) {
    if (await verifyWebhookSignature(rawBody, signature, secret)) {
      valid = true;
      matchedSecret = secret;
      break;
    }
  }
  if (!valid) {
    // B-02: record the rejection (count + last time, per estimated account).
    // The unverified body is used only to estimate the account — never processed.
    c.executionCtx.waitUntil(recordSignatureFailure(db, estimateAccountsForBody(rawBody, accounts)).catch(() => {}));
    console.warn('[webhook] signature verification failed; rejecting request');
    return c.json({ error: 'invalid signature' }, 403);
  }

  let body: WebhookPayload;
  try {
    body = JSON.parse(rawBody) as WebhookPayload;
  } catch {
    console.error('[webhook] failed to parse body');
    return c.json({ status: 'ok' }, 200);
  }

  console.log('[webhook] object:', body.object, 'entries:', body.entry?.length ?? 0);

  if (body.object !== 'instagram') {
    console.log('Skipping non-instagram webhook, object:', body.object);
    return c.json({ status: 'ok' }, 200);
  }

  if (!Array.isArray(body.entry)) return c.json({ error: 'Invalid entries' }, 400);
  const accepted: IgAccount[] = [];
  for (const entry of body.entry) {
    const account = pickAccountForEntry(accounts, entry.id);
    if (!account || account.ig_user_id !== entry.id || ((await readAppSecret(account, c.env)) || c.env.IG_APP_SECRET) !== matchedSecret) continue;
    const events = [
      ...(entry.messaging ?? []).map((value) => ({ kind: 'messaging', value })),
      ...(entry.standby ?? []).map((value) => ({ kind: 'standby', value })),
      ...(entry.changes ?? []).map((change) => ({ kind: change.field, value: change.value })),
    ];
    // Acknowledge only after durable ingestion succeeds. A D1 error returns
    // non-2xx and Meta can retry; previously accepted events deduplicate.
    await queueWebhookEvents(db, account.id, events, resumeCount);
    c.executionCtx.waitUntil(recordWebhookReceived(db, account.id).catch(() => {}));
    accepted.push(account);
  }
  if (accepted.length) c.executionCtx.waitUntil(recordSignatureSuccess(db, accepted.map((a) => a.id)).catch(() => {}));
  if (accepted.length && c.env.TENANT_SCHEDULER) await armScheduler(c.env);
  c.executionCtx.waitUntil((async () => {
    for (const account of accepted) {
      const activity = await beginActivity(db);
      if (!activity) continue;
      try {
        const current = await getIgAccountById(db, account.id);
        if (!current || !current.is_active) continue;
        const client = await getAccountClient(c.env, db, current);
        await processQueuedWebhooks(db, client, current, c.env.WORKER_URL, c.env);
      } finally { await endActivity(db, activity); }
    }
  })());
  return c.json({ status: 'ok' }, 200);
});

export async function processQueuedWebhooks(db: D1Database, client: InstagramClient, account: IgAccount, workerUrl?: string, env?: CredentialEnv): Promise<void> {
  // Operator stop switch: keep receiving. Events are still drained while paused
  // so inbound DMs/comments are recorded, but every handler skips its automated
  // sends. Events that arrived while paused (or were still queued at resume
  // time) carry a marker, so they never trigger a reply.
  await drainWebhookEvents(db, account.id, async (event) => {
    const { [RECEIVED_WHILE_PAUSED_KEY]: marker, ...value } = JSON.parse(event.payload);
    const held = marker === true;
    const ref = toIgAccountRef(account, env);
    if (event.kind === 'messaging' || event.kind === 'standby') await handleMessagingEvent(db, client, value, workerUrl, ref, account.id, event.kind === 'standby', held);
    else if (event.kind === 'comments') await handleCommentEvent(db, client, value, account.ig_user_id, workerUrl, ref, account.id, held);
    else if (event.kind === 'mentions') await handleMentionEvent(db, client, value, ref, account.id, undefined, held);
    // B-15: live comments look like ordinary comment payloads — reuse that
    // pipeline (gate → rules → private reply). Requires the live_comments
    // app subscription and Advanced Access (要実機).
    else if (event.kind === 'live_comments') await handleCommentEvent(db, client, value, account.ig_user_id, workerUrl, ref, account.id, held);
    // B-20: ingest-only metrics events (never ack-less, never a DM path).
    else if (event.kind === 'message_reactions') await handleReactionEvent(db, client, value, ref, account.id);
    else if (event.kind === 'story_insights') await recordStoryInsights(db, account.id, value);
    // Anything else stays queued with kind recorded; add handlers here.
  });
  await processCommentRuleJobs(db, client, account.id);
}

/**
 * B-20: message_reactions ingestion. Only meaningful when a sender id is
 * present; recorded as an engagement log so scoring/reporting can use it
 * later. Reactions never open the 24h window and never trigger a send.
 */
async function handleReactionEvent(
  db: D1Database,
  _client: InstagramClient,
  value: { reaction?: { mid?: string; action?: string; reaction?: string; emoji?: string }; from?: { id?: string } },
  igAccount?: IgAccountRef,
  accountId?: string,
): Promise<void> {
  const senderId = value.from?.id ?? (value as { sender?: { id?: string } }).sender?.id;
  if (!senderId) return;
  const follower = await getFriendByIgsid(db, senderId);
  if (!follower) return;
  await forwardLinkedInstagramEngagement(db, {
    followerId: follower.id,
    eventType: 'instagram_message_reacted',
    sourceEventId: `${accountId ?? 'default'}:${value.reaction?.mid ?? 'reaction'}`,
    subjectKey: accountId ?? 'default',
    metadata: { accountId: accountId ?? null, action: value.reaction?.action ?? null, reaction: value.reaction?.reaction ?? value.reaction?.emoji ?? null },
  });
}

/** B-20: story_insights change values — keep the latest snapshot per account. */
export async function recordStoryInsights(db: D1Database, accountId: string, value: unknown): Promise<void> {
  await db.prepare(
    `INSERT INTO integration_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', datetime('now'))`,
  ).bind(`health:story_insights:${accountId}`, JSON.stringify({ receivedAt: new Date().toISOString(), value })).run().catch(() => {});
}

export async function getOrRefreshFollower(db: D1Database, client: InstagramClient, igsid: string, accountId?: string, username?: string) {
  const existing = await getFriendByIgsid(db, igsid);
  if (existing && existing.account_id !== accountId) throw new Error('Follower account mismatch');
  const freshness = await db.prepare('SELECT profile_fetched_at FROM followers WHERE igsid=?').bind(igsid).first<{ profile_fetched_at: string | null }>();
  if (existing && freshness?.profile_fetched_at && Date.parse(freshness.profile_fetched_at) > Date.now() - 86_400_000) return existing;
  let profile;
  try { profile = await client.getUserProfile(igsid); } catch { /* keep the last known profile */ }
  if (!profile && existing) return existing;
  const follower = await upsertFriend(db, {
    igsid, username: profile?.username ?? username ?? null, displayName: profile?.name ?? null,
    pictureUrl: profile?.profile_pic ?? null, isFollowing: profile?.is_user_follow_business ?? false,
    followerCount: profile?.follower_count ?? null, isVerified: profile?.is_verified_user ?? false, accountId,
  });
  if (profile) await db.prepare('UPDATE followers SET profile_fetched_at=? WHERE id=?').bind(new Date().toISOString(), follower.id).run();
  return follower;
}

/** CONNECT: handshake, data only (nothing is sent): link the follower to the
 *  LINE uid carried by the tracked link. A CONNECT: older than the one already
 *  applied never replaces it. `late` deliveries may only replace an existing
 *  link when the stored send time shows that it is not newer. */
async function recordConnectLink(db: D1Database, text: string, followerId: number | string, timestamp: number, late = false): Promise<'linked' | 'superseded' | 'no_uid' | 'invalid'> {
  const token = text.slice(8).trim();
  // Look up token in tracked_links (ref_code = token, destination contains uid)
  const link = await db
    .prepare("SELECT destination_url FROM tracked_links WHERE ref_code = ?")
    .bind(token)
    .first<{ destination_url: string }>();
  if (!link) return 'invalid';
  // Extract uid from destination URL
  const uid = new URL(link.destination_url).searchParams.get('uid');
  if (!uid) return 'no_uid';
  const timed = Number.isFinite(timestamp) && timestamp > 0;
  const sentAt = timed ? Math.min(timestamp, Date.now()) : Date.now();
  // The ordering is checked inside the update so concurrent drains cannot slip between.
  const metadata = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  const updated = await db
    .prepare(`UPDATE followers SET external_user_id = ?, metadata = json_set(${metadata}, '$.connect_sent_at', ?), updated_at = datetime('now')
      WHERE id = ? AND COALESCE(json_extract(${metadata}, '$.connect_sent_at'), 0) <= ?${late ? ` AND (external_user_id IS NULL${timed ? ` OR json_extract(${metadata}, '$.connect_sent_at') IS NOT NULL` : ''})` : ''}
      RETURNING id`)
    .bind(uid, sentAt, followerId, sentAt)
    .first();
  return updated ? 'linked' : 'superseded';
}

export async function handleMessagingEvent(
  db: D1Database,
  igClient: InstagramClient,
  event: MessagingEvent,
  workerUrl?: string,
  igAccount?: IgAccountRef,
  accountId?: string,
  observeOnly = false,
  receivedWhilePaused = false,
): Promise<void> {
  const senderId = event.sender.id;

  // Skip echo messages (our own outgoing messages)
  if (event.message?.is_echo) return;

  const follower = observeOnly
    ? (await getFriendByIgsid(db,senderId)) ?? await upsertFriend(db,{ igsid:senderId,accountId })
    : await getOrRefreshFollower(db, igClient, senderId, accountId);
  if (accountId && follower.account_id !== accountId) throw new Error('Follower account mismatch');
  // Use the event timestamp, not retry/processing time, to avoid extending the
  // messaging window when old webhooks are replayed or drain after downtime.
  if ((event.message || event.postback) && Number.isFinite(event.timestamp) && event.timestamp > 0 && event.timestamp <= Date.now() + 300_000) {
    const inbound = new Date(Math.min(event.timestamp, Date.now())).toISOString();
    await db.prepare(`UPDATE followers SET last_inbound_at=?,messaging_owner=? WHERE id=? AND (last_inbound_at IS NULL OR julianday(last_inbound_at)<=julianday(?))`).bind(inbound, observeOnly ? 'standby' : 'primary', follower.id, inbound).run();
  }

  if (observeOnly && (!Number.isFinite(event.timestamp) || event.timestamp <= 0 || event.timestamp > Date.now()+300_000)) await db.prepare("UPDATE followers SET messaging_owner='standby' WHERE id=?").bind(follower.id).run();
  const eligible = await messagingEligibility(db,follower.id,accountId);
  if (observeOnly || eligible !== 'eligible') {
    if (event.message || event.postback) await logMessage(db,{ followerId:follower.id,direction:'in',messageType:'text',triggerSource:null,body:JSON.stringify({ text:event.message?.text ?? event.postback?.title ?? '[attachment]', channel:observeOnly?'standby':'messaging' }) });
    // The queue payload is cleared after this, so an account link must not be
    // lost just because no confirmation DM can be sent.
    const text = event.message?.quick_reply?.payload ?? event.message?.text ?? '';
    if (!observeOnly && text.startsWith('CONNECT:')) await recordConnectLink(db, text, follower.id, event.timestamp, true);
    return;
  }
  // Operator stop switch: inbound bookkeeping above still runs, but no
  // automated send below happens while paused. A DM received while paused must
  // not wake up reply-waiting jobs either, or they would all fire on resume.
  const paused = receivedWhilePaused || await isOutboundPaused(db);
  if (accountId && !paused) await resumeCommentJobs(db,follower.id,accountId);

  const inboundId = event.message?.mid ?? event.postback?.mid;
  if (inboundId) {
    await forwardLinkedInstagramEngagement(db, {
      followerId: follower.id,
      eventType: 'instagram_dm_received',
      sourceEventId: `${accountId ?? 'default'}:${inboundId}`,
      subjectKey: accountId ?? 'default',
      metadata: {
        accountId: accountId ?? null,
        kind: event.postback ? 'postback' : event.message?.attachments?.length ? 'attachment' : 'text',
      },
    });
  }

  // Story reply (GAP#8): detected independently of the text/quick-reply
  // handling, so an attachment-only story reply still gets its log entry and
  // mileage event. Uses the story id as the subject so LINE-side scoring can
  // see which story produced the reply.
  const story = event.message?.reply_to?.story ?? null;
  if (story) {
    // messages_log.trigger_source has a CHECK constraint (additive-only
    // migration policy), so the story-reply kind lives in the body JSON.
    await db
      .prepare(
        `INSERT INTO messages_log (follower_id, direction, message_type, body, trigger_source)
         VALUES (?, 'in', 'text', ?, NULL)`,
      )
      .bind(follower.id, JSON.stringify({ text: event.message?.text ?? '', kind: 'story_reply', story }))
      .run();
    await forwardLinkedInstagramEngagement(db, {
      followerId: follower.id,
      eventType: 'instagram_story_replied',
      sourceEventId: `${accountId ?? 'default'}:story:${event.message?.mid ?? senderId}`,
      subjectKey: story.id ?? story.url ?? null,
      metadata: { accountId: accountId ?? null, storyUrl: story.url ?? null, text: event.message?.text ?? '' },
    });
  }

  // Quick replies arrive as the button label in `text` plus the machine
  // payload in `message.quick_reply.payload` (GAP#1b). Branch on the
  // payload so selections route through gates/scenarios like keywords.
  const quickPayload = event.message?.quick_reply?.payload;
  const incomingText = quickPayload ?? event.message?.text ?? '';

  // B-16: messaging_referral — ig.me/m/xxx?ref=… (and ad) entry points.
  // The ref lands on the follower as metadata.ref (source tag), is logged
  // like any inbound, is attached to the mileage event, and can trigger a
  // scenario whose dm_keyword matches the ref value.
  if (event.referral && typeof event.referral.ref === 'string') {
    const ref = event.referral.ref.slice(0, 256);
    try {
      await db.prepare(`UPDATE followers SET metadata = json_set(COALESCE(metadata,'{}'), '$.ref', ?, '$.ref_source', ?, '$.ref_received_at', ?) WHERE id = ?`)
        .bind(ref, event.referral.source ?? null, new Date().toISOString(), follower.id).run();
    } catch { /* metadata is best-effort */ }
    await db.prepare(`INSERT INTO messages_log (follower_id, direction, message_type, body, trigger_source) VALUES (?, 'in', 'text', ?, NULL)`)
      .bind(follower.id, JSON.stringify({ text: '', kind: 'messaging_referral', ref, source: event.referral.source ?? null })).run();
    await forwardLinkedInstagramEngagement(db, {
      followerId: follower.id,
      eventType: 'instagram_referral_received',
      sourceEventId: `${accountId ?? 'default'}:ref:${ref}`,
      subjectKey: ref,
      metadata: { accountId: accountId ?? null, ref, source: event.referral.source ?? null },
    });
    if (!paused && ref) {
      const scenarios = await getScenarios(db, { accountId });
      for (const scenario of scenarios) {
        if (scenario.trigger_type === 'dm_keyword' && scenario.is_active && scenario.trigger_keyword && ref.includes(scenario.trigger_keyword)) {
          const existing = await db.prepare(`SELECT id FROM follower_scenarios WHERE follower_id = ? AND scenario_id = ?`).bind(follower.id, scenario.id).first<{ id: string }>();
          if (!existing) {
            const friendScenario = await enrollFriendInScenario(db, follower.id, scenario.id);
            const steps = await getScenarioSteps(db, scenario.id);
            const firstStep = steps[0];
            if (firstStep && firstStep.delay_minutes === 0 && friendScenario.status === 'active') {
              await processSingleDelivery(db, igClient, { ...friendScenario, id: String(friendScenario.id), follower_id: String(friendScenario.follower_id), scenario_id: String(friendScenario.scenario_id) }, workerUrl, true);
            }
          }
          break;
        }
      }
    }
    return;
  }

  if (incomingText) {
    if (!story) {
      // Log incoming message (story replies are logged above).
      await db
        .prepare(
          `INSERT INTO messages_log (follower_id, direction, message_type, body, trigger_source)
           VALUES (?, 'in', ?, ?, NULL)`,
        )
        .bind(
          follower.id,
          quickPayload ? 'quick_reply' : 'text',
          JSON.stringify(quickPayload ? { text: event.message?.text ?? '', payload: quickPayload } : { text: incomingText }),
        )
        .run();
    }

    // Check LINE Harness UUID linkage token
    if (incomingText.startsWith('CONNECT:')) {
      const result = await recordConnectLink(db, incomingText, follower.id, event.timestamp);
      // CONNECT: is an account-linking handshake, not marketing automation:
      // the link itself is always recorded, but the confirmation DM is an
      // outbound send and is dropped while paused — never queued, so it cannot
      // be delivered late after unpausing.
      if (result === 'linked' && !paused) {
        await igClient.sendText(senderId, '✅ LINE連携が完了しました！LINEとInstagramのアカウントが紐づけられました。');
        await db
          .prepare(
            `INSERT INTO messages_log (follower_id, direction, message_type, body, trigger_source)
             VALUES (?, 'out', 'text', ?, 'manual')`,
          )
          .bind(follower.id, JSON.stringify({ text: 'LINE連携完了通知' }))
          .run();
      } else if (result === 'invalid' && !paused) {
        await igClient.sendText(senderId, '❌ 無効な連携コードです。LINEから再度リンクを取得してください。');
      }
      return; // Don't process further
    }

    // Operator stop switch (U22): everything below is an automated send.
    if (paused) return;

    if (accountId && await resumeCommentGate(db,igClient,{id:follower.id,igsid:senderId},accountId,igAccount)) return;

    // Engagement gate DM keyword trigger
    try {
      const triggered = await triggerGateForDmKeyword(db, igClient, {
        text: incomingText,
        follower: { id: follower.id, igsid: senderId },
        igAccount,
        accountId,
      });
      if (triggered) {
        // Skip scenario triggers if gate fired
        return;
      }
    } catch (err) {
      console.error('DM keyword gate trigger failed:', err);
    }

    // Check dm_keyword scenario triggers
    {
      const scenarios = await getScenarios(db, { accountId });
      for (const scenario of scenarios) {
        if (
          scenario.trigger_type === 'dm_keyword' &&
          scenario.is_active &&
          scenario.trigger_keyword
        ) {
          if (incomingText.includes(scenario.trigger_keyword)) {
            const existing = await db
              .prepare(`SELECT id FROM follower_scenarios WHERE follower_id = ? AND scenario_id = ?`)
              .bind(follower.id, scenario.id)
              .first<{ id: string }>();
            if (!existing) {
              const friendScenario = await enrollFriendInScenario(db, follower.id, scenario.id);

              // Immediate delivery of first step if delay=0
              const steps = await getScenarioSteps(db, scenario.id);
              const firstStep = steps[0];
              if (firstStep && firstStep.delay_minutes === 0 && friendScenario.status === 'active') {
                await processSingleDelivery(db,igClient,{...friendScenario,id:String(friendScenario.id),follower_id:String(friendScenario.follower_id),scenario_id:String(friendScenario.scenario_id)},workerUrl,true);
              }
            }
            break;
          }
        }
      }
    }
  } else if (story) {
    // Attachment-only story reply: logged and forwarded above, nothing to branch.
    return;
  }

  if (event.message && !event.message.text && !event.message.quick_reply && !event.message.reply_to?.story) {
    await logMessage(db, { followerId: follower.id, direction: 'in', messageType: 'text', body: JSON.stringify({ text: '[attachment]' }), triggerSource: null });
    if (!paused && accountId && await resumeCommentGate(db, igClient, { id: follower.id, igsid: senderId }, accountId, igAccount)) return;
  }

  if (event.message?.attachments?.some((attachment) => attachment.type === 'story_mention')) {
    await handleMentionEvent(db, igClient, { mentioned_user_id: senderId }, igAccount, accountId, undefined, paused);
  }

  // A button press received while paused is still part of the conversation
  // history; only the follow-check action (which replies) is skipped.
  if (event.postback && paused) {
    await logMessage(db, {
      followerId: follower.id,
      direction: 'in',
      messageType: 'quick_reply',
      body: `[ボタン] ${event.postback.title ?? event.postback.payload ?? ''}`,
      triggerSource: null,
    });
  }

  // Handle postback events
  if (event.postback && !paused) {
    const payload = parsePostbackPayload(event.postback.payload ?? '');
    if (payload.kind === 'check_follow') {
      try {
        await handleFollowCheckPostback(db, igClient, {
          gateId: payload.gateId,
          deliveryId: payload.deliveryId,
          igsid: senderId,
          workerBaseUrl: workerUrl,
          igAccount,
        });
        // Log button press as inbound gate message
        const postbackTitle = event.postback.title ?? event.postback.payload ?? '';
        await logMessage(db, {
          followerId: follower.id,
          direction: 'in',
          messageType: 'quick_reply',
          body: `[ボタン] ${postbackTitle}`,
          triggerSource: 'gate',
        });
      } catch (err) {
        console.error('Follow check postback failed:', err);
      }
    } else {
      console.log('Unknown postback payload:', event.postback.payload);
    }
  }
}

async function handleCommentEvent(
  db: D1Database,
  igClient: InstagramClient,
  value: { id: string; text: string; from: { id: string; username: string }; media: { id: string; media_product_type?: string }; created_time?: string },
  igUserId: string,
  _workerUrl?: string,
  igAccount?: IgAccountRef,
  accountId?: string,
  receivedWhilePaused = false,
): Promise<void> {
  const senderId = value.from.id;
  const commentText = value.text;
  const mediaId = value.media.id;

  // Skip our own comments — when the gate posts a public reply via
  // postCommentToMedia, IG fires a comment webhook for that too. Without
  // this guard we'd try to DM ourselves, fail, and pollute the gate
  // delivery table with a self-trigger.
  if (senderId === igUserId) {
    return;
  }

  // Comment-only users need no messaging-profile lookup before their private reply.
  const follower = (await getFriendByIgsid(db,senderId)) ?? await upsertFriend(db,{ igsid:senderId,username:value.from.username,accountId });
  if (accountId && follower.account_id !== accountId) throw new Error('Follower account mismatch');

  await forwardLinkedInstagramEngagement(db, {
    followerId: follower.id,
    eventType: 'instagram_comment_created',
    sourceEventId: `${accountId ?? 'default'}:${value.id}`,
    subjectKey: mediaId,
    metadata: { accountId: accountId ?? null, mediaId },
  });

  // B-18: NG-word / spam auto-hide (before gates and rules).
  const hidden = !!accountId && await hideCommentIfModerated(db, igClient, accountId, value);

  // Operator stop switch: skip gate triggers and comment rules while paused.
  // Inbound engagement forwarding above still runs so LINE mileage is kept.
  // Read the switch here, not earlier, so a pause that started during the steps
  // above cannot leave a reply job behind to be sent on resume.
  if (receivedWhilePaused || await isOutboundPaused(db)) {
    // The queue payload is cleared once drained, so a comment that gets no
    // reply because of the stop switch is recorded here.
    await logMessage(db, {
      followerId: follower.id,
      direction: 'in',
      messageType: 'text',
      body: JSON.stringify({ text: commentText ?? '', kind: 'comment', commentId: value.id, mediaId }),
      triggerSource: null,
    });
    return;
  }
  if (hidden) return;

  // Engagement gate trigger — runs FIRST so a configured gate takes precedence
  // over the legacy comment-rule flow. If a gate fires, we skip the rule loop
  // and the gate-triggered scenarios below to avoid double DMs.
  let gateFired = false;
  try {
    gateFired = await triggerGateForComment(db, igClient, {
      postId: mediaId,
      commentText,
      follower: { id: follower.id, igsid: senderId },
      commentId: value.id,
      commentCreatedAt: value.created_time,
      isLive: value.media.media_product_type === 'LIVE',
      commenterUsername: value.from?.username,
      igAccount,
      accountId,
    });
  } catch (err) {
    // A matched gate owns this comment. Never fall through to a second sender.
    throw err;
  }

  // Check comment rules (match by keyword + optional media filter)
  // Only when no gate fired — gates supersede legacy rules.
  const commentRules = gateFired
    ? { results: [] as Array<{
        id: string;
        keyword: string;
        match_type: 'exact' | 'contains' | 'regex' | 'any_comment';
        media_id: string | null;
        response_type: string;
        response_body: string;
        delay_seconds: number;
        reply_text?: string | null;
        reply_mode?: string | null;
      }> }
    : await db
        .prepare(
          // Rule precedence:
          //   1. keyword-specific rules (exact / contains / regex) before catch-all
          //   2. post-scoped rules before account-wide rules (media_id NOT NULL first)
          //   3. oldest first (stable)
          // Without (2) a global `any_comment` would always shadow a later
          // post-specific `any_comment` on the same post.
          `SELECT * FROM comment_rules WHERE is_active = 1
           ${accountId ? 'AND account_id = ?' : ''}
           ORDER BY CASE match_type WHEN 'any_comment' THEN 1 ELSE 0 END ASC,
                    CASE WHEN media_id IS NULL THEN 1 ELSE 0 END ASC,
                    created_at ASC`,
        )
        .bind(...(accountId ? [accountId] : []))
        .all<{
          id: string;
          keyword: string;
          match_type: 'exact' | 'contains' | 'regex' | 'any_comment';
          media_id: string | null;
          response_type: string;
          response_body: string;
          delay_seconds: number;
          reply_text?: string | null;
          reply_mode?: string | null;
        }>();

  for (const rule of commentRules.results) {
    // Media filter: if rule specifies a media_id, only match that post
    if (rule.media_id && rule.media_id !== mediaId) continue;

    let isMatch = false;
    if (rule.match_type === 'any_comment') {
      // No keyword check — any comment on the targeted media (or all media
      // when media_id is NULL) fires the rule.
      isMatch = true;
    } else if (rule.match_type === 'exact') {
      isMatch = commentText === rule.keyword;
    } else if (rule.match_type === 'contains') {
      isMatch = commentText.toLowerCase().includes(rule.keyword.toLowerCase());
    } else if (rule.match_type === 'regex') {
      try {
        isMatch = new RegExp(rule.keyword, 'i').test(commentText);
      } catch {
        isMatch = false;
      }
    }

    if (isMatch) {
      if (!accountId) throw new Error('Comment rule requires an account');
      const expandedBody = rule.response_body
        .replace(/\{\{igsid\}\}/g, senderId)
        .replace(/\{\{username\}\}/g, value.from.username)
        .replace(/\{\{follower_id\}\}/g, String(follower.id));
      const replyText = commentRulePublicReply(rule.reply_text, value.from.username);
      await enqueueCommentRuleJob(db, {
        accountId, ruleId: rule.id, commentId: value.id, followerId: follower.id,
        messageType: rule.response_type, body: expandedBody, replyText, delaySeconds: rule.delay_seconds, mediaId, commentCreatedAt: value.created_time, isLive: value.media.media_product_type === 'LIVE',
        replyMode: normalizeReplyMode(rule.reply_mode),
      });

      break; // Only send first matching rule
    }
  }

  // Check comment-triggered scenarios — skip if a gate fired
  if (gateFired) return;
  const scenarios = await getScenarios(db, { accountId });
  for (const scenario of scenarios) {
    if (scenario.trigger_type === 'comment' && scenario.is_active) {
      const keywordMatch = !scenario.trigger_keyword || commentText.toLowerCase().includes(scenario.trigger_keyword.toLowerCase());
      if (keywordMatch) {
        const existing = await db
          .prepare(`SELECT id FROM follower_scenarios WHERE follower_id = ? AND scenario_id = ?`)
          .bind(follower.id, scenario.id)
          .first<{ id: string }>();
        if (!existing) {
          const enrollment = await enrollFriendInScenario(db, follower.id, scenario.id);
          await db.prepare("UPDATE follower_scenarios SET next_step_at=NULL,end_reason='awaiting_inbound' WHERE id=? AND status='active'").bind(enrollment.id).run();
        }
      }
    }
  }

}

// ── Story/Post Mention Handler ──
async function handleMentionEvent(
  db: D1Database,
  igClient: InstagramClient,
  value: { media_id?: string; comment_id?: string; mentioned_user_id?: string },
  igAccount?: IgAccountRef,
  accountId?: string,
  sourceEventId?: string,
  receivedWhilePaused = false,
): Promise<void> {
  // B-14: a comments/caption mention carries {media_id, comment_id} and no
  // sender. The content lives in the mentioned_comment / mentioned_media
  // node; fetch it, record it, and run comment rules with a public mention
  // reply. Story mentions (DM attachment path) keep the DM flow below.
  if (value.comment_id || (value.media_id && !value.mentioned_user_id)) {
    await handleMentionContentEvent(db, igClient, value, igAccount, accountId, sourceEventId, receivedWhilePaused);
    return;
  }

  // When someone mentions us in their story, send them a DM
  const mentionerId = (value as any).from?.id ?? (value as any).mentioned_user_id;
  if (!mentionerId) return;

  const mentionerUsername = (value as any).from?.username ?? 'friend';

  // Upsert follower
  const follower = await upsertFriend(db, {
    igsid: mentionerId,
    username: mentionerUsername,
    displayName: null,
    pictureUrl: null,
    accountId,
  });

  // Engagement forwarding runs regardless of DM eligibility — a caption/media
  // mention still counts as an engagement even when messaging isn't eligible.
  await forwardLinkedInstagramEngagement(db, {
    followerId: follower.id,
    eventType: 'instagram_story_mentioned',
    sourceEventId: sourceEventId ?? `${accountId ?? 'default'}:${mentionerId}:${value.media_id ?? 'mention'}`,
    subjectKey: value.media_id ?? accountId ?? 'default',
    metadata: { accountId: accountId ?? null, mediaId: value.media_id ?? null },
  });

  // A caption/media mention is not itself an inbound DM.
  if (await messagingEligibility(db,follower.id,accountId) !== 'eligible') return;

  // Operator stop switch: skip automated sends while paused.
  if (receivedWhilePaused || await isOutboundPaused(db)) return;

  // Engagement gate trigger (story_mention) — fires before the legacy thank-you DM
  // so a configured campaign takes precedence over the hard-coded reply.
  try {
    const triggered = await triggerGateForStoryMention(db, igClient, {
      follower: { id: follower.id, igsid: mentionerId },
      igAccount,
      accountId,
    });
    if (triggered) return;
  } catch (err) {
    console.error('Story mention gate trigger failed:', err);
  }

  // Send thank you DM (fallback when no gate matches)
  try {
    await igClient.sendText(
      mentionerId,
      `@${mentionerUsername} ストーリーズでメンションありがとう！🙏✨ とても嬉しいです！`,
    );

    await db
      .prepare(
        `INSERT INTO messages_log (follower_id, direction, message_type, body, trigger_source)
         VALUES (?, 'out', 'text', ?, 'manual')`,
      )
      .bind(follower.id, JSON.stringify({ text: `ストーリーズメンション自動返信 to @${mentionerUsername}` }))
      .run();
  } catch (err) {
    console.error('Mention DM failed:', err);
  }
}

/**
 * B-14: comments/caption mention ingestion. The webhook only gives
 * {media_id, comment_id}; the sender never comes with the event, so the
 * content is read from the mentioned node. Everything is recorded in
 * mention_events (additive migration), matched against comment rules, and
 * answered with a public reply via POST /{ig-user-id}/mentions. Mentions do
 * NOT open the 24h DM window, so no DM is attempted.
 */
async function handleMentionContentEvent(
  db: D1Database,
  igClient: InstagramClient,
  value: { media_id?: string; comment_id?: string },
  igAccount?: IgAccountRef,
  accountId?: string,
  sourceEventId?: string,
  receivedWhilePaused = false,
): Promise<void> {
  const commentId = value.comment_id ?? null;
  const mediaId = value.media_id ?? null;
  const kind = commentId ? 'comment' : 'media';
  let text: string | null = null;
  let username: string | null = null;
  let contentMediaId: string | null = mediaId;
  try {
    if (commentId) {
      const comment = await igClient.getMentionedComment(commentId);
      text = comment.text ?? null;
      username = comment.username ?? null;
      contentMediaId = comment.media?.id ?? mediaId;
    } else if (mediaId) {
      const media = await igClient.getMentionedMedia(mediaId);
      text = media.caption ?? null;
      username = media.username ?? null;
    }
  } catch (error) {
    console.warn('[webhook] mention content fetch failed:', error instanceof Error ? error.name : 'unknown');
  }

  // Record (mention_events, additive migration 0026).
  const record = await db.prepare(
    `INSERT INTO mention_events (account_id, kind, comment_id, media_id, username, text)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(accountId ?? 'default', kind, commentId, contentMediaId, username, text).first<{ id: number }>().catch(() => null);

  // Operator stop switch: record but never auto-reply while paused.
  if (receivedWhilePaused || await isOutboundPaused(db)) return;

  // Comment rules (media filter + keyword) — same precedence as comments.
  if (!accountId) return;
  const rules = await db.prepare(
    `SELECT * FROM comment_rules WHERE is_active = 1 AND account_id = ?
     ORDER BY CASE match_type WHEN 'any_comment' THEN 1 ELSE 0 END ASC,
              CASE WHEN media_id IS NULL THEN 1 ELSE 0 END ASC,
              created_at ASC`,
  ).bind(accountId).all<{
    id: string; keyword: string; match_type: string; media_id: string | null; response_type: string; response_body: string; reply_text?: string | null;
  }>();
  const mentionText = text ?? '';
  for (const rule of rules.results) {
    if (rule.media_id && rule.media_id !== contentMediaId) continue;
    let isMatch = false;
    if (rule.match_type === 'any_comment') isMatch = true;
    else if (rule.match_type === 'exact') isMatch = mentionText === rule.keyword;
    else if (rule.match_type === 'contains') isMatch = mentionText.toLowerCase().includes(rule.keyword.toLowerCase());
    else if (rule.match_type === 'regex') { try { isMatch = new RegExp(rule.keyword, 'i').test(mentionText); } catch { isMatch = false; } }
    if (!isMatch) continue;

    // Codex review: rule.response_body is a DM payload (JSON) — never send it
    // publicly. The public mention reply uses only the operator's reply_text.
    const replyText = rule.reply_text ? commentRulePublicReply(rule.reply_text, username ?? '') : null;
    const message = (replyText ?? `${username ? `@${username} ` : ''}メンションありがとうございます！`);
    try {
      // Public mention reply: POST /{ig-user-id}/mentions with comment_id
      // when available; caption mentions reply on the media itself.
      await igClient.sendMentionReply(message.slice(0, 1000), commentId ?? undefined, commentId ? undefined : (contentMediaId ?? undefined));
      await db.prepare('UPDATE mention_events SET replied = 1, replied_at = ? WHERE id = ?').bind(new Date().toISOString(), record?.id ?? 0).run().catch(() => {});
    } catch (error) {
      console.warn('[webhook] mention reply failed:', error instanceof Error ? error.name : 'unknown');
    }
    break; // first matching rule only, same as comment events
  }
  void igAccount;
  void sourceEventId;
}

export { webhook };

export const DEFAULT_COMMENT_RULE_REPLY = '@{{username}} コメントありがとう！📩 DMを送りました！';

/**
 * Public reply text for a comment rule, separate from the DM body.
 * NULL keeps the historical default text, '' disables the public reply.
 */
export function commentRulePublicReply(template: string | null | undefined, username: string): string | null {
  const text = template === null || template === undefined ? DEFAULT_COMMENT_RULE_REPLY : template;
  if (!text.trim()) return null;
  return text.replace(/\{\{\s*username\s*\}\}/g, username);
}
