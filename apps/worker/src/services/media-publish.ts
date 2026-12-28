import { getDueMediaPosts, getProcessingMediaPosts, getMediaPostById, updateMediaPost, type MediaPost, type MediaPostMediaItem, jstNow } from '@ig-harness/db';
import { InstagramApiError, type InstagramClient } from '@ig-harness/ig-sdk';
const MAX_ATTEMPTS = 3;
const DEFAULT_QUOTA_TOTAL = 50; // Fallback only; prefer Meta's returned quota_total.
// How long a publish request with an unknown outcome is re-checked before a person has to look.
// The cron runs every 5 minutes, so 15 minutes gives three read-only checks instead of one.
const PUBLISH_CONFIRM_WINDOW_MS = 15 * 60000;
const PUBLISH_PENDING = '公開の結果を確認中です。Instagramから応答が届かなかったため、自動で確認します。同じ投稿を作り直さないでください。';
const PUBLISH_UNCONFIRMED = 'publication_unconfirmed: inspect Instagram before creating another post';
export async function processMediaPosts(db: D1Database, client: InstagramClient, accountId: string, now = jstNow()): Promise<void> {
    for (const post of await getDueMediaPosts(db, accountId, now))
        await startPost(db, client, post);
    for (const post of await getProcessingMediaPosts(db, accountId))
        await advancePost(db, client, post);
}
export async function kickImmediate(db: D1Database, client: InstagramClient, postId: string): Promise<void> {
    const post = await getMediaPostById(db, postId);
    if (!post || post.status !== 'scheduled' || !await startPost(db, client, post))
        return;
    const current = await getMediaPostById(db, postId);
    if (current?.status === 'processing')
        await advancePost(db, client, current);
}
async function claimPhase(db: D1Database, id: string, from: string, to: string): Promise<MediaPost | null> {
    const result = await db.prepare("UPDATE media_posts SET phase=?,phase_started_at=? WHERE id=? AND status='processing' AND phase=? RETURNING *")
        .bind(to, new Date().toISOString(), id, from).first<MediaPost>();
    return result;
}
async function startPost(db: D1Database, client: InstagramClient, post: MediaPost): Promise<boolean> {
    let claimed = false;
    try {
        const limit = await client.getPublishingLimit();
        const total = limit.config?.quota_total ?? DEFAULT_QUOTA_TOTAL;
        if (limit.quota_usage >= total) {
            await updateMediaPost(db, post.id, { error: `publishing quota exhausted (${limit.quota_usage}/${total}); will retry next cycle` });
            return false;
        }
        const result = await db.prepare("UPDATE media_posts SET status='processing',phase='creating',phase_started_at=? WHERE id=? AND status='scheduled'").bind(new Date().toISOString(), post.id).run();
        if (!result.meta.changes)
            return false;
        claimed = true;
        const media = JSON.parse(post.media) as MediaPostMediaItem[];
        if (post.post_type === 'carousel') {
            await updateMediaPost(db, post.id, { phase: 'children_pending', child_creation_ids: '[]', status: 'processing', error: null });
            await prepareChildren(db, client, { ...post, status: 'processing', phase: 'children_pending', child_creation_ids: '[]' });
            return true;
        }
        const item = media[0]!;
        const created = await client.createMediaContainer({
            imageUrl: item.type === 'image' ? item.url : undefined, videoUrl: item.type === 'video' ? item.url : undefined,
            ...(post.post_type === 'reel' ? { mediaType: 'REELS' as const, coverUrl: item.coverUrl, thumbOffset: item.thumbOffset, trialGraduation: item.trialGraduation } : post.post_type === 'story' ? { mediaType: 'STORIES' as const } : {}),
            ...(post.post_type === 'story' ? {} : { caption: post.caption ?? undefined }),
        });
        await updateMediaPost(db, post.id, { status: 'processing', phase: 'polling', creation_id: created.id, error: null });
        return true;
    }
    catch (error) {
        if (claimed)
            await mutationFailure(db, post, error, 'creation_unconfirmed', isTrialReel(post));
        else
            await recordReadFailure(db, post, error);
        return false;
    }
}
async function prepareChildren(db: D1Database, client: InstagramClient, post: MediaPost): Promise<void> {
    const media = JSON.parse(post.media) as MediaPostMediaItem[];
    let ids = JSON.parse(post.child_creation_ids ?? '[]') as string[];
    const deadline = Date.now() + 15000;
    while (ids.length < media.length && Date.now() < deadline) {
        const claim = await claimPhase(db, post.id, 'children_pending', 'creating_child');
        if (!claim)
            return;
        ids = JSON.parse(claim.child_creation_ids ?? '[]') as string[];
        if (ids.length >= media.length) {
            await updateMediaPost(db, post.id, { phase: 'children_pending' });
            return;
        }
        const item = media[ids.length]!;
        try {
            const child = await client.createMediaContainer({ imageUrl: item.type === 'image' ? item.url : undefined, videoUrl: item.type === 'video' ? item.url : undefined, mediaType: item.type === 'video' ? 'VIDEO' : undefined, isCarouselItem: true });
            ids.push(child.id);
            await updateMediaPost(db, post.id, { child_creation_ids: JSON.stringify(ids), phase: 'children_pending', error: null });
        }
        catch (error) {
            await mutationFailure(db, post, error, 'child_creation_unconfirmed');
            return;
        }
    }
    // The next processor tick checks every child's status before creating a parent.
}
async function advancePost(db: D1Database, client: InstagramClient, post: MediaPost): Promise<void> {
    const phase = post.phase ?? 'pending';
    let publishSent = phase === 'publishing';
    if (['creating', 'creating_child', 'creating_parent'].includes(phase)) {
        if (post.phase_started_at && Date.parse(post.phase_started_at) < Date.now() - 5 * 60000)
            await updateMediaPost(db, post.id, { status: 'failed', phase: 'uncertain', error: 'container_creation_unconfirmed: inspect the existing container before retrying' });
        return;
    }
    try {
        if (post.post_type === 'carousel' && !post.creation_id) {
            const ids = JSON.parse(post.child_creation_ids ?? '[]') as string[];
            const count = (JSON.parse(post.media) as MediaPostMediaItem[]).length;
            if (count < 2 || ids.length > count || (phase === 'pending' && ids.length < count)) {
                await updateMediaPost(db,post.id,{status:'failed',phase:'uncertain',error:'incomplete carousel state: inspect the saved children before retrying'});
                return;
            }
            if (ids.length < count) {
                await prepareChildren(db, client, post);
                return;
            }
            let ready = true;
            for (const id of ids) {
                const state = await client.getContainerStatus(id);
                if (['ERROR', 'EXPIRED', 'PUBLISHED'].includes(state.status_code)) {
                    await updateMediaPost(db, post.id, { status: 'failed', error: `carousel child ${state.status_code}` });
                    return;
                }
                if (state.status_code !== 'FINISHED')
                    ready = false;
            }
            if (!ready || !await claimPhase(db, post.id, phase, 'creating_parent'))
                return;
            try {
                const parent = await client.createMediaContainer({ mediaType: 'CAROUSEL', children: ids, caption: post.caption ?? undefined });
                await updateMediaPost(db, post.id, { creation_id: parent.id, phase: 'polling', error: null });
            }
            catch (error) {
                await mutationFailure(db, post, error, 'parent_creation_unconfirmed');
            }
            return;
        }
        if (!post.creation_id) {
            await updateMediaPost(db, post.id, { status: 'failed', error: 'processing post without creation_id' });
            return;
        }
        const status = await client.getContainerStatus(post.creation_id);
        if (status.status_code === 'PUBLISHED') {
            await markRecovered(db, post);
            return;
        }
        if (phase === 'publishing') {
            // The publish request was already sent once. Never send it again: only read, then give up.
            if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED')
                await updateMediaPost(db, post.id, { status: 'failed', phase: 'uncertain', error: `container ${status.status_code} after the publish request; inspect Instagram before creating another post` });
            else
                await failIfPublishWindowPassed(db, post);
            return;
        }
        if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') {
            await updateMediaPost(db, post.id, { status: 'failed', error: `container ${status.status_code}` });
            return;
        }
        if (status.status_code !== 'FINISHED' || !await claimPhase(db, post.id, phase, 'publishing'))
            return;
        publishSent = true;
        try {
            const result = await client.publishMedia(post.creation_id);
            await updateMediaPost(db, post.id, { status: 'published', phase: 'published', published_media_id: result.id, error: null });
        }
        catch (error) {
            if (error instanceof InstagramApiError && error.status < 500) {
                await mutationFailure(db, post, error, 'publication_unconfirmed');
                return;
            }
            // Timeout, 5xx or a dropped connection: Instagram may still publish. Keep the row in
            // processing/publishing so later ticks read the same container instead of failing now.
            await updateMediaPost(db, post.id, { attempt_count: post.attempt_count + 1, error: PUBLISH_PENDING });
            try {
                if ((await client.getContainerStatus(post.creation_id)).status_code === 'PUBLISHED')
                    await markRecovered(db, post);
            }
            catch { /* the next tick reads it again */ }
        }
    }
    catch (error) {
        if (publishSent)
            await failIfPublishWindowPassed(db, post);
        else
            await recordReadFailure(db, post, error);
    }
}
async function markRecovered(db: D1Database, post: MediaPost): Promise<void> {
    // The container node has no field for the published media id, so it stays unrecorded.
    await updateMediaPost(db, post.id, { status: 'published', phase: 'published', error: 'recovered: container already PUBLISHED; media id unrecorded' });
}
async function failIfPublishWindowPassed(db: D1Database, post: MediaPost): Promise<void> {
    const started = Date.parse(post.phase_started_at ?? '');
    if (Number.isFinite(started) && started >= Date.now() - PUBLISH_CONFIRM_WINDOW_MS)
        return;
    await updateMediaPost(db, post.id, { status: 'failed', phase: 'uncertain', error: PUBLISH_UNCONFIRMED });
}
function isTrialReel(post: MediaPost): boolean {
    try {
        return post.post_type === 'reel' && Boolean((JSON.parse(post.media) as MediaPostMediaItem[])[0]?.trialGraduation);
    }
    catch {
        return false;
    }
}
async function mutationFailure(db: D1Database, post: MediaPost, error: unknown, reason: string, trialReel = false): Promise<void> {
    const definite = error instanceof InstagramApiError && error.status < 500;
    await updateMediaPost(db, post.id, { status: 'failed', phase: definite ? 'rejected' : 'uncertain', attempt_count: post.attempt_count + 1, error: definite ? (trialReel ? describeTrialRejection(error) : describeError(error)) : `${reason}: inspect Instagram before creating another post` });
}
/** A refused trial reel: say what Instagram answered, because the usual permission text hides the cause. */
function describeTrialRejection(error: InstagramApiError): string {
    const detail = [`HTTP ${error.status}`, error.code !== undefined ? `code ${error.code}` : '', error.subcode !== undefined ? `subcode ${error.subcode}` : '', error.metaMessage ? `"${error.metaMessage}"` : ''].filter(Boolean).join(', ');
    // Only Instagram's own wording proves a trial-eligibility refusal. A bare code 10/200 can also be a
    // missing publish permission, so that case keeps the permission text and adds the trial hint.
    const text = error.tokenExpired ? describeError(error)
        : /trial/i.test(error.metaMessage ?? '') ? 'このアカウントではトライアルリールがまだ使えない可能性があります（フォロワー数などInstagram側の条件）。普通のリールなら投稿できる場合があります。'
        : [10, 200].includes(error.code ?? -1) ? `${describeError(error)} トライアルリールの場合は、アカウントがInstagram側の条件（フォロワー数など）を満たしていない可能性もあります。普通のリールで投稿できるか確認してください。`
        : describeError(error);
    return `${text} [Instagram: ${detail}]`;
}
async function recordReadFailure(db: D1Database, post: MediaPost, error: unknown): Promise<void> {
    const attempts = post.attempt_count + 1;
    await updateMediaPost(db, post.id, { ...(attempts >= MAX_ATTEMPTS ? { status: 'failed' as const } : {}), attempt_count: attempts, error: describeError(error) });
}
function describeError(error: unknown): string {
    if (error instanceof InstagramApiError) {
        if (error.tokenExpired)
            return 'トークンが失効しています。設定から再接続してください（190）。';
        if ([10, 200].includes(error.code ?? -1))
            return '権限エラー: instagram_business_content_publish とアクセスレベルを確認してください。';
        return `Instagram API ${error.status}${error.code ? ` (code ${error.code})` : ''}`;
    }
    return 'Instagram APIの確認に失敗しました。接続状態を確認してください。';
}
