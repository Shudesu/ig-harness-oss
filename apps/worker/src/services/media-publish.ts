import { getDueMediaPosts, getProcessingMediaPosts, getMediaPostById, updateMediaPost, type MediaPost, type MediaPostMediaItem, jstNow } from '@ig-harness/db';
import { InstagramApiError, InstagramTransportError, type InstagramClient, type RecentMedia } from '@ig-harness/ig-sdk';
const MAX_ATTEMPTS = 3;
const DEFAULT_QUOTA_TOTAL = 50; // Fallback only; prefer Meta's returned quota_total.
// How long a publish request with an unknown outcome is re-checked before a person has to look.
// The cron runs every 5 minutes, so 15 minutes gives three read-only checks instead of one.
const PUBLISH_CONFIRM_WINDOW_MS = 15 * 60000;
const PUBLISH_PENDING = '公開の結果を確認中です。Instagramから応答が届かなかったため、自動で確認します。同じ投稿を作り直さないでください。';
const PUBLISH_UNCONFIRMED = 'publication_unconfirmed: inspect Instagram before creating another post';
// Instagram stamps a post with its publish time in whole seconds. Anything stamped before our claim
// existed before the request and can never be its result, so only that rounding is allowed for.
const MEDIA_TIME_ROUNDING_MS = 1000;
const RECENT_MEDIA_LIMIT = 25;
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
    // The row as it was when its publish request was claimed; set once that request may have left.
    let sent: MediaPost | null = phase === 'publishing' ? post : null;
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
        if (phase === 'publishing') {
            // The publish request was already sent once. Never send it again: only read, then give up.
            await confirmSentPublish(db, client, post, storedReason(post), false);
            return;
        }
        const status = await client.getContainerStatus(post.creation_id);
        if (status.status_code === 'PUBLISHED') {
            await updateMediaPost(db, post.id, { status: 'published', phase: 'published', error: 'recovered: container already PUBLISHED; media id unrecorded' });
            return;
        }
        if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') {
            await updateMediaPost(db, post.id, { status: 'failed', error: `container ${status.status_code}` });
            return;
        }
        if (status.status_code !== 'FINISHED')
            return;
        sent = await claimPhase(db, post.id, phase, 'publishing');
        if (!sent)
            return;
        try {
            const result = await client.publishMedia(post.creation_id);
            await updateMediaPost(db, post.id, { status: 'published', phase: 'published', published_media_id: result.id, error: null });
        }
        catch (error) {
            if (error instanceof InstagramApiError && error.status < 500) {
                await mutationFailure(db, post, error, 'publication_unconfirmed');
                return;
            }
            // Timeout, 5xx or an unreadable answer: Instagram may still publish. Keep the row in
            // processing/publishing so later ticks read Instagram instead of failing now.
            const reason = publishFailureReason(error);
            console.warn(`[media-publish] publish outcome unknown post=${post.id} type=${post.post_type} reason=${reason}`);
            await settlePublishing(db, post.id, { attempt_count: sent.attempt_count + 1, error: `${PUBLISH_PENDING} [reason: ${reason}]` });
            // Same run: record it only when the post itself is found, so a later tick can still learn its id.
            await confirmSentPublish(db, client, sent, reason, true);
        }
    }
    catch (error) {
        if (sent)
            await failIfPublishWindowPassed(db, sent, storedReason(sent));
        else
            await recordReadFailure(db, post, error);
    }
}
/** The short cause kept in the pending text. A row cut off mid-request (no text yet) reads as interrupted. */
function storedReason(post: MediaPost): string {
    return /\[reason: ([a-z0-9_]+)/.exec(post.error ?? '')?.[1] ?? 'interrupted';
}
/** Short cause of a publish call that ended without a clear answer. Never Meta's text, a URL or a token. */
function publishFailureReason(error: unknown): string {
    if (error instanceof InstagramApiError)
        return `http_${error.status}`;
    if (error instanceof InstagramTransportError)
        return error.kind;
    return 'unknown';
}
/**
 * Writes only while the row is still waiting on its one publish request, so overlapping runs settle it once.
 * A media id is taken in the same statement that checks no other record holds it.
 */
async function settlePublishing(db: D1Database, id: string, updates: { status?: 'published' | 'failed'; phase?: string; published_media_id?: string; attempt_count?: number; error: string }): Promise<boolean> {
    const fields = Object.entries(updates).filter(([, value]) => value !== undefined);
    const unowned = updates.published_media_id === undefined ? '' : ' AND NOT EXISTS (SELECT 1 FROM media_posts other WHERE other.id<>media_posts.id AND other.account_id=media_posts.account_id AND other.published_media_id=?)';
    const result = await db.prepare(`UPDATE media_posts SET ${fields.map(([key]) => `${key}=?`).join(',')},updated_at=? WHERE id=? AND status='processing' AND phase='publishing'${unowned}`)
        .bind(...fields.map(([, value]) => value), jstNow(), id, ...(unowned ? [updates.published_media_id] : [])).run();
    return (result.meta.changes ?? 0) > 0;
}
/**
 * Read-only check of a publish request whose answer never arrived: the container's state, then the
 * account's newest posts. Nothing here can publish. `requireMedia` settles only on a found post.
 */
async function confirmSentPublish(db: D1Database, client: InstagramClient, post: MediaPost, reason: string, requireMedia: boolean): Promise<void> {
    let container = 'unread';
    try {
        container = (await client.getContainerStatus(post.creation_id!)).status_code;
    }
    catch { /* the post list below, or a later tick, can still answer */ }
    if (container === 'ERROR' || container === 'EXPIRED') {
        await settlePublishing(db, post.id, { status: 'failed', phase: 'uncertain', error: `container ${container} after the publish request; inspect Instagram before creating another post [reason: ${reason}]` });
        return;
    }
    let found: MediaLookup = { media: null, candidates: 0 };
    try {
        found = await findPublishedMedia(db, client, post);
    }
    catch { /* unreadable list: decide from the container alone */ }
    // Without a caption the list alone proves nothing; then the container has to say PUBLISHED too.
    if (found.media && (container === 'PUBLISHED' || normalizeCaption(post.caption))) {
        await settlePublishing(db, post.id, { status: 'published', phase: 'published', published_media_id: found.media.id, error: `recovered: publish answer missing [reason: ${reason}]; container=${container}; matched the post published_at=${new Date(parseGraphTime(found.media.timestamp)).toISOString()}` });
        return;
    }
    if (requireMedia)
        return;
    if (container === 'PUBLISHED') {
        // Published for certain, but which post it is stays open: never guess between look-alikes.
        await settlePublishing(db, post.id, { status: 'published', phase: 'published', error: `recovered: publish answer missing [reason: ${reason}]; container=PUBLISHED; media id unrecorded (candidates=${found.candidates})` });
        return;
    }
    await failIfPublishWindowPassed(db, post, found.candidates > 1 ? `${reason}; candidates=${found.candidates}` : reason);
}
type MediaLookup = { media: RecentMedia | null; candidates: number };
/**
 * The one post that can only be this row's: published after the request, same kind, same caption,
 * and not owned or claimable by another row. Two or more candidates give no answer.
 */
async function findPublishedMedia(db: D1Database, client: InstagramClient, post: MediaPost): Promise<MediaLookup> {
    const started = Date.parse(post.phase_started_at ?? '');
    // Stories are not on the media edge and carry no caption to compare.
    if (post.post_type === 'story' || !Number.isFinite(started))
        return { media: null, candidates: 0 };
    const caption = normalizeCaption(post.caption);
    const since = started - MEDIA_TIME_ROUNDING_MS;
    const { media: recent, hasMore } = await client.listRecentMedia(RECENT_MEDIA_LIMIT);
    // More pages and nothing here older than the request: later posts may continue there, so uniqueness is unknown.
    if (hasMore && !recent.some((media) => parseGraphTime(media?.timestamp) < since))
        return { media: null, candidates: 0 };
    let candidates = recent.filter((media) => typeof media?.id === 'string' && media.id
        && parseGraphTime(media.timestamp) >= since && sameKind(post, media) && normalizeCaption(media.caption) === caption);
    if (candidates.length) {
        const owned = await db.prepare(`SELECT published_media_id FROM media_posts WHERE account_id=? AND id<>? AND published_media_id IN (${candidates.map(() => '?').join(',')})`)
            .bind(post.account_id, post.id, ...candidates.map((media) => media.id)).all<{ published_media_id: string }>();
        const taken = new Set(owned.results.map((row) => row.published_media_id));
        candidates = candidates.filter((media) => !taken.has(media.id));
    }
    if (candidates.length !== 1)
        return { media: null, candidates: candidates.length };
    // Another row with the same caption whose own publish has no recorded post could be the owner.
    // 'uncertain' also holds rows that failed before any publish request; those cannot own a post.
    // Nor can a row whose publish request was claimed after this post already existed.
    const postedAt = parseGraphTime(candidates[0]!.timestamp);
    const rivals = await db.prepare("SELECT caption,phase,error,phase_started_at FROM media_posts WHERE account_id=? AND id<>? AND post_type=? AND published_media_id IS NULL AND phase IN ('publishing','published','uncertain') AND phase_started_at>=?")
        .bind(post.account_id, post.id, post.post_type, new Date(started - PUBLISH_CONFIRM_WINDOW_MS - MEDIA_TIME_ROUNDING_MS).toISOString()).all<{ caption: string | null; phase: string; error: string | null; phase_started_at: string }>();
    if (rivals.results.some((row) => normalizeCaption(row.caption) === caption && !(Date.parse(row.phase_started_at) > postedAt + MEDIA_TIME_ROUNDING_MS) && (row.phase !== 'uncertain' || /^publication_unconfirmed|after the publish request/.test(row.error ?? ''))))
        return { media: null, candidates: 2 };
    return { media: candidates[0]!, candidates: 1 };
}
function sameKind(post: MediaPost, media: RecentMedia): boolean {
    if (post.post_type === 'reel')
        return media.media_product_type ? media.media_product_type === 'REELS' : media.media_type === 'VIDEO';
    if (media.media_product_type && media.media_product_type !== 'FEED')
        return false;
    return media.media_type === (post.post_type === 'carousel' ? 'CAROUSEL_ALBUM' : 'IMAGE');
}
function normalizeCaption(caption: string | null | undefined): string {
    return (caption ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}
/** Graph timestamps end in +0000, which not every parser accepts. NaN never matches. */
function parseGraphTime(value: string | undefined): number {
    return Date.parse((value ?? '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
}
async function failIfPublishWindowPassed(db: D1Database, post: MediaPost, reason: string): Promise<void> {
    const started = Date.parse(post.phase_started_at ?? '');
    if (Number.isFinite(started) && started >= Date.now() - PUBLISH_CONFIRM_WINDOW_MS)
        return;
    await settlePublishing(db, post.id, { status: 'failed', phase: 'uncertain', error: `${PUBLISH_UNCONFIRMED} [reason: ${reason}]` });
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
