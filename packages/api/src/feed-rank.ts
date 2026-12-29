import { AppError } from "./errors.js";
import { isAllowedUsernameCharset } from "@my-tuums/auth/rules";
import {
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  isNull,
  lte,
  ne,
  not,
  notExists,
  sql,
  type AnyColumn,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias, unionAll, type PgColumn } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import {
  feedRankSnapshot,
  follow,
  game,
  post,
  postLike,
  postRepost,
  user,
  type FeedRankSnapshotItem,
} from "@my-tuums/db/schema";
import {
  FEED_RANK_AUTHOR_PENALTY,
  FEED_RANK_CAP_AUTHOR_LIKES,
  FEED_RANK_CAP_AUTHOR_REPOSTS,
  FEED_RANK_CAP_FAVORITE_GAME,
  FEED_RANK_CAP_LIKE_TOPIC,
  FEED_RANK_CAP_POPULARITY,
  FEED_RANK_CAP_REPLY_TOPIC,
  FEED_RANK_CAP_REPOST_TOPIC,
  FEED_RANK_FRESHNESS_BUCKET_MS,
  FEED_RANK_FRESHNESS_HALF_LIFE_HOURS,
  FEED_RANK_HISTORY_LIMIT,
  FEED_RANK_MAX_SNAPSHOTS_PER_VIEWER,
  FEED_RANK_POOL_LIMIT,
  FEED_RANK_SNAPSHOT_TTL_MS,
  FEED_RANK_SPARSE_THRESHOLD,
  FEED_RANK_SUGGESTION_LIMIT,
  FEED_RANK_SUGGESTION_SCAN_LIMIT,
  FEED_RANK_TAGS_PER_POST,
  FEED_RANK_THREAD_WALK_MAX_DEPTH,
  FEED_RANK_WEIGHT_FAVORITE_GAME,
  FEED_RANK_WEIGHT_FOLLOW,
  FEED_RANK_WEIGHT_FRESHNESS,
  FEED_RANK_WEIGHT_LIKE_AFFINITY,
  FEED_RANK_WEIGHT_POPULARITY_LIKE,
  FEED_RANK_WEIGHT_POPULARITY_REPLY,
  FEED_RANK_WEIGHT_POPULARITY_REPOST,
  FEED_RANK_WEIGHT_REPLY_TOPIC,
  FEED_RANK_WEIGHT_REPOST_AFFINITY,
  FEED_RANK_WINDOW_DAYS,
  FEED_RANK_WINDOW_MAX_DAYS,
  RANK_SNAPSHOT_INVALID_MESSAGE,
  SEARCH_QUERY_MAX_LENGTH,
} from "./constants.js";
import type { RankContinuationPosition } from "./cursor.js";
import { containsHashtag, containsPostText } from "./search-text.js";
import { textIn } from "./sql.js";
import { isForeignKeyViolation, withTransactionRetry } from "./transactions.js";
import { userCardColumns, viewerHasRequested, viewerIsFollowing } from "./users.js";
import {
  invisibleAuthor,
  invisibleAuthorOf,
  privatePostHidden,
  privateUserHiddenOf,
} from "./visibility.js";

/**
 * Candidate sourcing, snapshot
 * persistence, the chronological continuation and follow suggestions over the
 * pg tables. Scoring stays the shared pure `scorePost`/`diversifyScores`; this
 * module never ranks in SQL.
 *
 * Every instant comes from the caller's `now`, used for the window cutoffs,
 * the bucketed freshness clock and the snapshot's own `created_at`/`expiry`.
 * The snapshot's `items` is jsonb, so the driver returns the array directly.
 */

type RankStore = Pick<PgDatabase, "select" | "execute" | "$with" | "with">;

interface RankCandidate {
  postId: string;
  authorId: string;
  content: string;
  createdAt: Date;
  reposterId: string | null;
  eventAt: Date;
  followed: boolean;
  likeCount: number;
  repostCount: number;
  replyCount: number;
}

// What scoring counts leaves out the author's own likes, reposts and replies. The numbers
// a reader sees (`postSelection` in posts.ts) include them.
const likeCountOf = (postId: SQLWrapper, authorId: SQLWrapper) =>
  sql<number>`(select count(*) from ${postLike} where ${postLike.postId} = ${postId} and ${postLike.userId} <> ${authorId})`;

const repostCountOf = (postId: SQLWrapper, authorId: SQLWrapper) =>
  sql<number>`(select count(*) from ${postRepost} where ${postRepost.postId} = ${postId} and ${postRepost.userId} <> ${authorId})`;

const replyCountOf = (postId: SQLWrapper, authorId: SQLWrapper) =>
  sql<number>`(select count(*) from ${post} as reply where reply.parent_id = ${postId} and reply.author_id <> ${authorId} and reply.deleted_at is null)`;

const rankReposter = alias(user, "rank_reposter");
const laterRepost = alias(postRepost, "later_repost");
const laterReposter = alias(user, "later_reposter");

/** The most follows a feed looks up one by one; past it, a walk over the posts is faster. */
export const FEW_FOLLOWED_RANKED = 85;
export const FEW_FOLLOWED_CHRONOLOGICAL = 50;

/** Up to this many matches, a filtered feed looks at them alone. */
export const RARE_MATCH_LIMIT = 500;

/**
 * Ids a feed keeps to, read before it: given a short list, Postgres looks the rows up; given the
 * same rows as a subquery, it tests every post. Null when they are too many: the feed then tests.
 */
interface FewIds {
  /** The viewer and everyone they follow, for Following. */
  followedIds: string[] | null;
  /** The posts that may carry the game's tag. `containsHashtag` still decides. */
  taggedIds: string[] | null;
}

/** Every id in `rows`, or null when there are more than `most`. */
const fewIds = (rows: SQL, most: number) =>
  sql<string[] | null>`(
    select case when count(*) <= ${most} then coalesce(array_agg(few.id), '{}') end
    from (${rows} limit ${most + 1}) as few
  )`;

function followedIdsOf(viewerId: string | null, most: number) {
  return fewIds(
    sql`select ${viewerId}::text as id
      union all
      select ${follow.followingId} from ${follow} where ${follow.followerId} = ${viewerId}`,
    most + 1,
  );
}

function taggedIdsOf(gameHashtagKey: PgColumn) {
  return fewIds(
    sql`select ${post.id} as id from ${post}
      where public.mytuums_hashtags(${post.content}) @> array[${gameHashtagKey}]::text[]`,
    RARE_MATCH_LIMIT,
  );
}

/** `followedIds` for a chronological feed. A ranked one reads them with its history. */
export async function readFollowedIds(db: RankStore, viewerId: string | null) {
  const { rows } = await db.execute<{ ids: string[] | null }>(
    sql`select ${followedIdsOf(viewerId, FEW_FOLLOWED_CHRONOLOGICAL)} as ids`,
  );
  return rows[0]?.ids ?? null;
}

/** A game's tag and its `taggedIds`; undefined for an unknown game. */
export async function findGameTag(db: RankStore, slug: string) {
  const [found] = await db
    .select({ gameHashtagKey: game.hashtagKey, taggedIds: taggedIdsOf(game.hashtagKey) })
    .from(game)
    .where(eq(game.slug, slug))
    .limit(1);
  return found;
}

/** Whether `userId` is the viewer or someone they follow. */
export function inFollowing(
  args: { viewerId: string | null; followedIds: string[] | null },
  userId: AnyColumn<{ data: string }>,
) {
  return args.followedIds
    ? textIn(userId, args.followedIds)
    : sql`(${userId} = ${args.viewerId} or ${viewerIsFollowing(args.viewerId, userId)})`;
}

interface RankSource extends FewIds {
  viewerId: string;
  scope: RankScope;
  q: string | undefined;
  gameHashtagKey: string | undefined;
}

/** What a post must be to rank: its shape, the text and game filters, and visible to the viewer. */
function rankPostFilters(args: RankSource) {
  return and(
    isNull(post.parentId),
    isNull(post.deletedAt),
    isNull(post.removedAt),
    args.scope === "discover" ? ne(post.authorId, args.viewerId) : undefined,
    args.q ? containsPostText(post.content, args.q) : undefined,
    args.gameHashtagKey ? containsHashtag(post.content, args.gameHashtagKey) : undefined,
    not(invisibleAuthor(args.viewerId)),
    not(privatePostHidden(args.viewerId)),
  );
}

function rankAuthoredScope(args: RankSource) {
  return args.scope === "following" ? inFollowing(args, post.authorId) : undefined;
}

/** The repost arm's actor filters: scope plus the reposter's own visibility. */
function rankReposterFilters(
  args: RankSource,
  repost: typeof postRepost | typeof laterRepost = postRepost,
  reposter: typeof rankReposter | typeof laterReposter = rankReposter,
) {
  return and(
    args.scope === "following" ? inFollowing(args, repost.userId) : undefined,
    not(invisibleAuthorOf(args.viewerId, reposter.id, reposter)),
    not(privateUserHiddenOf(args.viewerId, reposter)),
  );
}

/** No visible repost by someone else, up to `until`, is later than the row's own event. */
function noLaterRepost(db: RankStore, args: RankSource, isLater: SQL, until?: Date) {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(laterRepost)
      .innerJoin(laterReposter, eq(laterReposter.id, laterRepost.userId))
      .where(
        and(
          eq(laterRepost.postId, post.id),
          ne(laterRepost.userId, post.authorId),
          until ? lte(laterRepost.createdAt, until) : undefined,
          isLater,
          rankReposterFilters(args, laterRepost, laterReposter),
        ),
      ),
  );
}

/**
 * The original behind one `post_repost` row, when it may be listed and no later
 * repost replaces that row: a viral post gives one event, never its whole log.
 * An author's repost of their own post is no event here: it would make an old
 * post fresh again.
 *
 * Joined laterally. `limit 1` keeps Postgres from merging it into the outer
 * query, where it expects far too few rows, so it reads every post and repost and
 * sorts them; looked up per repost, the arm walks `post_repost_created_idx`
 * newest first and stops once the page is full.
 */
function rankOriginal(db: RankStore, args: RankSource, eligible: SQL | undefined, until?: Date) {
  return db
    .select({
      // A name no table in the correlated count subqueries carries, so a raw
      // `sql` reference to it resolves to this row, not to `post.id`.
      postId: sql<string>`${post.id}`.as("rank_post_id"),
      authorId: sql<string>`${post.authorId}`.as("rank_author_id"),
      content: post.content,
      createdAt: post.createdAt,
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        eq(post.id, postRepost.postId),
        ne(postRepost.userId, post.authorId),
        eligible,
        noLaterRepost(
          db,
          args,
          sql`(${laterRepost.createdAt}, ${laterRepost.userId}) > (${postRepost.createdAt}, ${postRepost.userId})`,
          until,
        ),
      ),
    )
    .limit(1)
    .as("rank_original");
}

async function collectRankCandidates(
  fetchPage: (after: RankCandidate | undefined) => Promise<RankCandidate[]>,
  gameHashtagKey: string | undefined,
): Promise<RankCandidate[]> {
  const candidates: RankCandidate[] = [];
  let after: RankCandidate | undefined;
  while (candidates.length < FEED_RANK_POOL_LIMIT) {
    const rows = await fetchPage(after);
    for (const row of rows) {
      if (!gameHashtagKey || extractRankHashtagKeys([row.content]).includes(gameHashtagKey)) {
        candidates.push(row);
        if (candidates.length === FEED_RANK_POOL_LIMIT) return candidates;
      }
    }
    if (rows.length < FEED_RANK_POOL_LIMIT) break;
    after = rows.at(-1);
  }
  return candidates;
}

async function fetchAuthoredCandidates(
  db: RankStore,
  args: RankSource & { cutoff: Date },
): Promise<RankCandidate[]> {
  return collectRankCandidates(async (after) => {
    const rows = await db
      .select({
        postId: post.id,
        // Inner-joined to `user`, so never an account tombstone's null.
        authorId: sql<string>`${post.authorId}`,
        content: post.content,
        createdAt: post.createdAt,
        followed: viewerIsFollowing(args.viewerId, post.authorId),
        likeCount: likeCountOf(post.id, post.authorId),
        repostCount: repostCountOf(post.id, post.authorId),
        replyCount: replyCountOf(post.id, post.authorId),
      })
      .from(post)
      .innerJoin(user, eq(user.id, post.authorId))
      .where(
        and(
          rankPostFilters(args),
          rankAuthoredScope(args),
          args.taggedIds ? textIn(post.id, args.taggedIds) : undefined,
          gte(post.createdAt, args.cutoff),
          after
            ? sql`(${post.createdAt}, ${post.id}) < (${sql.param(after.eventAt, post.createdAt)}, ${after.postId})`
            : undefined,
        ),
      )
      .orderBy(desc(post.createdAt), desc(post.id))
      .limit(FEED_RANK_POOL_LIMIT);
    return rows.map((row) => ({ ...row, reposterId: null, eventAt: row.createdAt }));
  }, args.gameHashtagKey);
}

/** The repost arm: each original once, at its latest visible repost. */
async function fetchRepostCandidates(
  db: RankStore,
  args: RankSource & { cutoff: Date },
): Promise<RankCandidate[]> {
  const original = rankOriginal(db, args, rankPostFilters(args));
  return collectRankCandidates(
    async (after) =>
      db
        .select({
          postId: original.postId,
          authorId: original.authorId,
          content: original.content,
          createdAt: original.createdAt,
          reposterId: postRepost.userId,
          eventAt: postRepost.createdAt,
          followed: viewerIsFollowing(args.viewerId, original.authorId),
          likeCount: likeCountOf(original.postId, original.authorId),
          repostCount: repostCountOf(original.postId, original.authorId),
          replyCount: replyCountOf(original.postId, original.authorId),
        })
        .from(postRepost)
        .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
        .innerJoinLateral(original, sql`true`)
        .where(
          and(
            rankReposterFilters(args),
            args.taggedIds ? textIn(postRepost.postId, args.taggedIds) : undefined,
            gte(postRepost.createdAt, args.cutoff),
            after
              ? sql`(${postRepost.createdAt}, ${postRepost.postId}) < (${sql.param(after.eventAt, postRepost.createdAt)}, ${after.postId})`
              : undefined,
          ),
        )
        .orderBy(desc(postRepost.createdAt), desc(postRepost.postId))
        .limit(FEED_RANK_POOL_LIMIT),
    args.gameHashtagKey,
  );
}

/**
 * The chronological continuation past a frozen snapshot, one query.
 *
 * A post's event is its latest visible repost, or its own creation. Each arm
 * drops a row a later repost replaces, so a post cannot repeat on a later page,
 * and each has its own cursor, order and limit, so it can read its index newest
 * first and stop once the page is full. It still reads the rest of the history
 * when a page cannot fill (few people followed, few matches) or when Postgres
 * expects less than a page.
 */
export async function rankContinuation(
  db: RankStore,
  args: {
    viewerId: string;
    snapshot: LoadedRankSnapshot;
    after: RankContinuationPosition | undefined;
    limit: number;
  },
): Promise<FeedRankSnapshotItem[]> {
  const { snapshot, after } = args;
  if (snapshot.gameSlug && !snapshot.gameHashtagKey) return [];
  const source: RankSource = {
    viewerId: args.viewerId,
    scope: snapshot.scope,
    q: snapshot.q ?? undefined,
    gameHashtagKey: snapshot.gameHashtagKey ?? undefined,
    followedIds: snapshot.followedIds,
    taggedIds: snapshot.taggedIds,
  };
  const eligible = and(
    rankPostFilters(source),
    not(
      textIn(
        post.id,
        snapshot.items.map((item) => item.postId),
      ),
    ),
  );
  const beforeCursor = (eventAt: PgColumn, postId: PgColumn) =>
    after
      ? sql`(${eventAt}, ${postId}) < (${sql.param(new Date(after.eventAt), eventAt)}, ${after.postId})`
      : undefined;
  // Arms looking for a rare word never fill a page, so each would fold every
  // post's text. One bounded scan finds the few matches and both arms keep to
  // them; past the limit the word is common enough for the arms to stop early.
  // Following's follow filter already keeps its repost arm small, and a tag's
  // few posts are already known.
  const matched = db.$with("rank_matched").as(
    db
      .select({ id: post.id })
      .from(post)
      .innerJoin(user, eq(user.id, post.authorId))
      .where(eligible)
      .limit(RARE_MATCH_LIMIT + 1),
  );
  const filtered =
    source.scope !== "following" && !source.taggedIds && Boolean(source.q ?? source.gameHashtagKey);
  const commonOrMatched = (postId: AnyColumn<{ data: string }>) => {
    if (source.taggedIds) return textIn(postId, source.taggedIds);
    return filtered
      ? sql`((select count(*) from ${matched}) > ${RARE_MATCH_LIMIT} or ${postId} in (select id from ${matched}))`
      : undefined;
  };
  const authored = db
    .select({
      postId: sql<string>`${post.id}`.as("rank_post_id"),
      reposterId: sql<string | null>`null`.as("reposter_id"),
      eventAt: sql<Date>`${post.createdAt}`.mapWith(post.createdAt).as("event_at"),
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        eligible,
        commonOrMatched(post.id),
        rankAuthoredScope(source),
        lte(post.createdAt, snapshot.createdAt),
        beforeCursor(post.createdAt, post.id),
        noLaterRepost(
          db,
          source,
          sql`${laterRepost.createdAt} >= ${post.createdAt}`,
          snapshot.createdAt,
        ),
      ),
    )
    .orderBy(desc(post.createdAt), desc(post.id))
    .limit(args.limit);
  const original = rankOriginal(
    db,
    source,
    and(
      eligible,
      // A post newer than its repost is the authored arm's, when it can show it.
      not(
        sql`(${and(
          gt(post.createdAt, postRepost.createdAt),
          lte(post.createdAt, snapshot.createdAt),
          rankAuthoredScope(source),
        )})`,
      ),
    ),
    snapshot.createdAt,
  );
  const reposted = db
    .select({
      postId: sql<string>`${postRepost.postId}`.as("rank_post_id"),
      reposterId: sql<string | null>`${postRepost.userId}`.as("reposter_id"),
      eventAt: sql<Date>`${postRepost.createdAt}`.mapWith(postRepost.createdAt).as("event_at"),
    })
    .from(postRepost)
    .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
    .innerJoinLateral(original, sql`true`)
    .where(
      and(
        commonOrMatched(postRepost.postId),
        rankReposterFilters(source),
        lte(postRepost.createdAt, snapshot.createdAt),
        beforeCursor(postRepost.createdAt, postRepost.postId),
      ),
    )
    .orderBy(desc(postRepost.createdAt), desc(postRepost.postId))
    .limit(args.limit);
  const events = unionAll(authored, reposted).as("rank_continuation_events");
  const rows = await (filtered ? db.with(matched) : db)
    .select({ postId: events.postId, reposterId: events.reposterId, eventAt: events.eventAt })
    .from(events)
    .orderBy(desc(events.eventAt), desc(events.postId))
    .limit(args.limit);
  return rows.map((row) => ({
    postId: row.postId,
    reposterId: row.reposterId,
    eventAt: new Date(row.eventAt).toISOString(),
  }));
}

interface ViewerHistory {
  authorLikeCounts: Map<string, number>;
  authorRepostCounts: Map<string, number>;
  favoriteGameKeys: Set<string>;
  replyTopicKeys: Set<string>;
  likedTopicKeys: Set<string>;
  repostedTopicKeys: Set<string>;
  hasAnyFollow: boolean;
  followedIds: string[] | null;
}

/**
 * The viewer's bounded history, without what they did on their own posts. The
 * thread walk is one recursive query (bounded to
 * `FEED_RANK_THREAD_WALK_MAX_DEPTH`) instead of one query per level.
 */
async function fetchViewerHistory(
  db: RankStore,
  viewerId: string,
  scope: RankScope,
): Promise<ViewerHistory> {
  // One round trip for every scalar history signal. The JSON aggregates keep
  // the four bounded lists and the follows in one row, so the whole
  // history costs two statements: this one and the thread walk below.
  const history = await db.execute<{
    likes: { id: string; authorId: string; content: string }[];
    reposts: { id: string; authorId: string; content: string }[];
    favorites: string[];
    replies: { id: string; parentId: string | null }[];
    hasFollow: boolean;
    followedIds: string[] | null;
  }>(sql`
    select
      (select coalesce(json_agg(json_build_object('id', post.id, 'authorId', post.author_id,
          'content', post.content)), '[]'::json)
       from (
         select post.id, post.author_id, post.content
         from post_like l
         join post on post.id = l.post_id
         join "user" on "user".id = post.author_id
         where l.user_id = ${viewerId}
           and post.deleted_at is null and post.removed_at is null
           and not ${invisibleAuthor(viewerId)}
           and not ${privatePostHidden(viewerId)}
         order by l.created_at desc, l.post_id desc
         limit ${FEED_RANK_HISTORY_LIMIT}
       ) post) as likes,
      (select coalesce(json_agg(json_build_object('id', post.id, 'authorId', post.author_id,
          'content', post.content)), '[]'::json)
       from (
         select post.id, post.author_id, post.content
         from post_repost r
         join post on post.id = r.post_id
         join "user" on "user".id = post.author_id
         where r.user_id = ${viewerId}
           and post.deleted_at is null and post.removed_at is null
           and not ${invisibleAuthor(viewerId)}
           and not ${privatePostHidden(viewerId)}
         order by r.created_at desc
         limit ${FEED_RANK_HISTORY_LIMIT}
       ) post) as reposts,
      (select coalesce(json_agg(f.hashtag_key), '[]'::json)
       from (
         select game.hashtag_key
         from game_favorite
         join game on game.igdb_id = game_favorite.game_id
         where game_favorite.user_id = ${viewerId}
         order by game_favorite.created_at desc
         limit ${FEED_RANK_HISTORY_LIMIT}
       ) f) as favorites,
      (select coalesce(json_agg(json_build_object('id', r.id, 'parentId', r.parent_id)), '[]'::json)
       from (
         select post.id, post.parent_id
         from post
         where post.author_id = ${viewerId}
           and post.parent_id is not null
           and post.deleted_at is null and post.removed_at is null
         order by post.created_at desc
         limit ${FEED_RANK_HISTORY_LIMIT}
       ) r) as replies,
      exists (select 1 from follow where follow.follower_id = ${viewerId}) as "hasFollow",
      ${scope === "following" ? followedIdsOf(viewerId, FEW_FOLLOWED_RANKED) : sql`null`} as "followedIds"`);

  const row = history.rows[0];
  // Filtered here, not in the query, which would read past every own post to fill its limit.
  const byOthers = (entry: { authorId: string }) => entry.authorId !== viewerId;
  const likes = (row?.likes ?? []).filter(byOthers);
  const reposts = (row?.reposts ?? []).filter(byOthers);
  const favorites = row?.favorites ?? [];
  const replies = row?.replies ?? [];

  const authorLikeCounts = new Map<string, number>();
  for (const entry of likes) {
    authorLikeCounts.set(entry.authorId, (authorLikeCounts.get(entry.authorId) ?? 0) + 1);
  }
  const authorRepostCounts = new Map<string, number>();
  for (const entry of reposts) {
    authorRepostCounts.set(entry.authorId, (authorRepostCounts.get(entry.authorId) ?? 0) + 1);
  }
  const favoriteGameKeys = new Set(favorites);
  const likedTopicKeys = scoredTags(likes.map((entry) => entry.content));
  const repostedTopicKeys = scoredTags(reposts.map((entry) => entry.content));

  let replyTopicKeys = new Set<string>();
  const parents = [...new Set(replies.map((reply) => reply.parentId).filter((id) => id !== null))];
  if (parents.length > 0) {
    // The second statement: each reply's immediate parent (depth 0) and thread
    // root. A hidden post keeps its place and loses only its text, so a hidden
    // root is never replaced by the post below it.
    const ancestorRows = await db.execute<{
      start_id: string;
      id: string;
      depth: number;
      content: string | null;
    }>(sql`
      with recursive ancestors(start_id, id, parent_id, depth) as (
        select post.id, post.id, post.parent_id, 0
        from post
        where post.id = any(${sql.param(parents)}) and post.author_id is distinct from ${viewerId}
        union all
        select ancestors.start_id, parent.id, parent.parent_id, ancestors.depth + 1
        from ancestors
        join post parent on parent.id = ancestors.parent_id
        where ancestors.depth < ${FEED_RANK_THREAD_WALK_MAX_DEPTH}
      )
      select ancestors.start_id, ancestors.id, ancestors.depth,
        case when post.deleted_at is null and post.removed_at is null
          and not ${invisibleAuthor(viewerId)}
          and not ${privatePostHidden(viewerId)}
        then post.content end as content
      from ancestors
      join post on post.id = ancestors.id
      join "user" on "user".id = post.author_id
      where ancestors.depth in (0, ${FEED_RANK_THREAD_WALK_MAX_DEPTH})
        or ancestors.parent_id is null`);

    const chainByStart = new Map<string, typeof ancestorRows.rows>();
    const contentById = new Map<string, string>();
    for (const ancestor of ancestorRows.rows) {
      const chain = chainByStart.get(ancestor.start_id) ?? [];
      chain.push(ancestor);
      chainByStart.set(ancestor.start_id, chain);
      if (ancestor.content !== null) contentById.set(ancestor.id, ancestor.content);
    }

    const topicPostIds = new Set<string>();
    const seenThreads = new Set<string>();
    for (const reply of replies) {
      if (!reply.parentId) continue;
      const chain = chainByStart.get(reply.parentId) ?? [];
      let root = reply.parentId;
      let rootDepth = -1;
      for (const ancestor of chain) {
        if (ancestor.depth > rootDepth) {
          root = ancestor.id;
          rootDepth = ancestor.depth;
        }
      }
      if (!seenThreads.has(root)) {
        seenThreads.add(root);
        topicPostIds.add(root);
        topicPostIds.add(reply.parentId);
      } else {
        topicPostIds.add(reply.parentId);
      }
    }
    const contents: string[] = [];
    for (const id of topicPostIds) {
      const content = contentById.get(id);
      if (content !== undefined) contents.push(content);
    }
    replyTopicKeys = scoredTags(contents);
  }

  return {
    authorLikeCounts,
    authorRepostCounts,
    favoriteGameKeys,
    replyTopicKeys,
    likedTopicKeys,
    repostedTopicKeys,
    hasAnyFollow: row?.hasFollow ?? false,
    followedIds: row?.followedIds ?? null,
  };
}

function hasAnyHistory(history: ViewerHistory): boolean {
  return (
    history.favoriteGameKeys.size > 0 ||
    history.replyTopicKeys.size > 0 ||
    history.authorLikeCounts.size > 0 ||
    history.authorRepostCounts.size > 0 ||
    history.hasAnyFollow
  );
}

export interface RankObservedEntry {
  postId: string;
  authorId: string;
  features: RankFeatures;
  score: number;
}

export interface BuiltRankSnapshot extends FewIds {
  id: string;
  createdAt: Date;
  expiresAt: Date;
  items: FeedRankSnapshotItem[];
  hasInterests: boolean;
  gameHashtagKey: string | null;
}

/** Build and store one viewer's frozen order. `now` is the caller's clock. */
export async function buildRankSnapshot(
  db: PgDatabase,
  args: {
    viewerId: string;
    scope: RankScope;
    q: string | undefined;
    gameSlug: string | undefined;
    now: Date;
    observe?: (entries: RankObservedEntry[]) => void;
  },
): Promise<BuiltRankSnapshot> {
  // One connection serves the request, so every read here waits for the one before.
  const viewerHistory = await fetchViewerHistory(db, args.viewerId, args.scope);
  const { followedIds } = viewerHistory;
  const tag = args.gameSlug ? await findGameTag(db, args.gameSlug) : undefined;
  const gameHashtagKey = tag?.gameHashtagKey ?? null;
  const taggedIds = tag?.taggedIds ?? null;
  if (args.gameSlug && !tag) {
    return persistRankSnapshot(db, {
      viewerId: args.viewerId,
      scope: args.scope,
      q: args.q,
      gameSlug: args.gameSlug,
      gameHashtagKey,
      items: [],
      hasInterests: hasAnyHistory(viewerHistory),
      followedIds,
      taggedIds,
      now: args.now,
    });
  }

  const windowCutoff = (days: number) => new Date(args.now.getTime() - days * 86_400_000);

  const armArgs = {
    viewerId: args.viewerId,
    scope: args.scope,
    q: args.q,
    gameHashtagKey: gameHashtagKey ?? undefined,
    followedIds,
    taggedIds,
  };
  const merge = (authored: RankCandidate[], reposts: RankCandidate[]): RankCandidate[] => {
    const byPost = new Map<string, RankCandidate>();
    for (const candidate of [...authored, ...reposts]) {
      const current = byPost.get(candidate.postId);
      if (!current || candidate.eventAt.getTime() > current.eventAt.getTime()) {
        byPost.set(candidate.postId, candidate);
      }
    }
    const scoped = [...byPost.values()];
    scoped.sort(
      (a, b) =>
        b.eventAt.getTime() - a.eventAt.getTime() ||
        (a.postId < b.postId ? -1 : 1) ||
        (a.reposterId ?? "").localeCompare(b.reposterId ?? ""),
    );
    return scoped.slice(0, FEED_RANK_POOL_LIMIT);
  };

  const cutoff = windowCutoff(FEED_RANK_WINDOW_DAYS);
  const maxCutoff = windowCutoff(FEED_RANK_WINDOW_MAX_DAYS);
  const authored = await fetchAuthoredCandidates(db, { ...armArgs, cutoff });
  // Few posts so far may mean a quiet week, so the reposts are read for the longer
  // window right away: a sparse pool then only reads its posts again.
  const reposts = await fetchRepostCandidates(db, {
    ...armArgs,
    cutoff: authored.length < FEED_RANK_SPARSE_THRESHOLD ? maxCutoff : cutoff,
  });
  let candidates = merge(
    authored,
    reposts.filter((repost) => repost.eventAt >= cutoff),
  );
  if (candidates.length < FEED_RANK_SPARSE_THRESHOLD) {
    const older = await fetchAuthoredCandidates(db, { ...armArgs, cutoff: maxCutoff });
    candidates = merge(older, reposts);
  }

  const bucketedNow = rankBucketedNow(args.now);
  const scored = candidates.map((candidate) => {
    const features = rankFeaturesOf(candidate, viewerHistory, args.viewerId, bucketedNow);
    return { candidate, features, score: scorePost(features) };
  });

  args.observe?.(
    scored.map((entry) => ({
      postId: entry.candidate.postId,
      authorId: entry.candidate.authorId,
      features: entry.features,
      score: entry.score,
    })),
  );
  // Stable, so equal scores stay newest first: every post of the current hour
  // has the same freshness, and nothing else may tell two of them apart.
  scored.sort((a, b) => b.score - a.score);
  const ordered = diversifyScores(scored, {
    authorOf: (entry) => entry.candidate.authorId,
    scoreOf: (entry) => entry.score,
  });

  const items: FeedRankSnapshotItem[] = ordered.map((entry) => ({
    postId: entry.candidate.postId,
    reposterId: entry.candidate.reposterId,
    eventAt: entry.candidate.eventAt.toISOString(),
  }));

  return persistRankSnapshot(db, {
    viewerId: args.viewerId,
    scope: args.scope,
    q: args.q,
    gameSlug: args.gameSlug,
    gameHashtagKey,
    items,
    hasInterests: hasAnyHistory(viewerHistory),
    followedIds,
    taggedIds,
    now: args.now,
  });
}

async function persistRankSnapshot(
  db: PgDatabase,
  args: FewIds & {
    viewerId: string;
    scope: RankScope;
    q: string | undefined;
    gameSlug: string | undefined;
    gameHashtagKey: string | null;
    items: FeedRankSnapshotItem[];
    hasInterests: boolean;
    now: Date;
  },
): Promise<BuiltRankSnapshot> {
  const id = crypto.randomUUID();
  const expiresAt = new Date(args.now.getTime() + FEED_RANK_SNAPSHOT_TTL_MS);
  try {
    return await withTransactionRetry(() =>
      db.transaction(async (tx) => {
        // One build per viewer: the lock is taken before the insert's snapshot,
        // so the overflow trim sees the previous build's committed row.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${args.viewerId}))`);
        const result = await tx.execute<{
          id: string;
          created_at: Date;
          expires_at: Date;
        }>(sql`
          with inserted as (
            insert into ${feedRankSnapshot}
              (id, viewer_id, scope, q, game_slug, game_hashtag_key, items, has_interests,
               created_at, expires_at)
            values (${id}, ${args.viewerId}, ${args.scope}, ${args.q ?? null},
              ${args.gameSlug ?? null}, ${args.gameHashtagKey},
              ${JSON.stringify(args.items)}::jsonb, ${args.hasInterests},
              ${args.now}, ${expiresAt})
            returning id, created_at, expires_at
          ),
          doomed as (
            (select id from ${feedRankSnapshot}
              where ${feedRankSnapshot.expiresAt} <= ${args.now}
              order by ${feedRankSnapshot.expiresAt}, ${feedRankSnapshot.id}
              limit 100)
            union
            (select id from ${feedRankSnapshot}
              where ${feedRankSnapshot.viewerId} = ${args.viewerId}
                and ${feedRankSnapshot.expiresAt} <= ${args.now})
            union
            (select id from ${feedRankSnapshot}
              where ${feedRankSnapshot.viewerId} = ${args.viewerId}
                and ${feedRankSnapshot.id} <> ${id}
              order by ${feedRankSnapshot.expiresAt} desc, ${feedRankSnapshot.id} desc
              limit 1 offset ${FEED_RANK_MAX_SNAPSHOTS_PER_VIEWER - 1})
          ),
          deleted as (
            delete from ${feedRankSnapshot}
            where ${feedRankSnapshot.id} in (select id from doomed)
          )
          select id, created_at, expires_at from inserted`);
        const row = result.rows[0];
        if (!row) throw new Error("Failed to build ranking.");
        return {
          id: row.id,
          createdAt: new Date(row.created_at),
          expiresAt: new Date(row.expires_at),
          items: args.items,
          hasInterests: args.hasInterests,
          gameHashtagKey: args.gameHashtagKey,
          followedIds: args.followedIds,
          taggedIds: args.taggedIds,
        };
      }),
    );
  } catch (error) {
    // The viewer's account can be deleted between the build and this insert;
    // a foreign-key failure is the account, not a server fault to leak raw.
    if (error instanceof Error && isForeignKeyViolation(error)) {
      throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
    }
    throw error;
  }
}

export interface LoadedRankSnapshot extends FewIds {
  id: string;
  createdAt: Date;
  scope: RankScope;
  q: string | null;
  gameSlug: string | null;
  gameHashtagKey: string | null;
  items: FeedRankSnapshotItem[];
  hasInterests: boolean;
  expiresAt: Date;
}

function invalidSnapshot(): never {
  throw new AppError("BAD_REQUEST", { message: RANK_SNAPSHOT_INVALID_MESSAGE });
}

export async function loadRankSnapshot(
  db: RankStore,
  args: {
    viewerId: string;
    snapshotId: string;
    scope: RankScope;
    q: string | undefined;
    gameSlug: string | undefined;
    now: Date;
  },
): Promise<LoadedRankSnapshot> {
  const [row] = await db
    .select({
      ...getTableColumns(feedRankSnapshot),
      followedIds:
        args.scope === "following"
          ? followedIdsOf(args.viewerId, FEW_FOLLOWED_RANKED)
          : sql<null>`null`,
      taggedIds: args.gameSlug ? taggedIdsOf(feedRankSnapshot.gameHashtagKey) : sql<null>`null`,
    })
    .from(feedRankSnapshot)
    .where(and(eq(feedRankSnapshot.id, args.snapshotId), gt(feedRankSnapshot.expiresAt, args.now)))
    .limit(1);
  if (!row || row.viewerId !== args.viewerId) invalidSnapshot();
  if (row.scope !== args.scope) invalidSnapshot();
  if ((args.q ?? null) !== row.q || (args.gameSlug ?? null) !== row.gameSlug) invalidSnapshot();
  return {
    id: row.id,
    createdAt: row.createdAt,
    scope: row.scope,
    q: row.q,
    gameSlug: row.gameSlug,
    gameHashtagKey: row.gameHashtagKey,
    items: row.items,
    hasInterests: row.hasInterests,
    expiresAt: row.expiresAt,
    followedIds: row.followedIds,
    taggedIds: row.taggedIds,
  };
}

export interface RankSuggestion {
  id: string;
  name: string;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
  viewerIsFollowing: boolean;
  hasRequested: boolean;
}

/** The first authors of the frozen order, without those already followed or asked. */
export async function suggestRankAuthors(
  db: RankStore,
  viewerId: string,
  items: readonly FeedRankSnapshotItem[],
  filters: { q: string | undefined; gameHashtagKey: string | null },
): Promise<RankSuggestion[]> {
  const scan = items.slice(0, FEED_RANK_SUGGESTION_SCAN_LIMIT);
  if (scan.length === 0) return [];
  const rows = await db
    .select({
      postId: post.id,
      content: post.content,
      card: {
        ...userCardColumns(),
        viewerIsFollowing: viewerIsFollowing(viewerId),
        hasRequested: viewerHasRequested(viewerId),
      },
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        textIn(
          post.id,
          scan.map((item) => item.postId),
        ),
        filters.q ? containsPostText(post.content, filters.q) : undefined,
        isNull(post.deletedAt),
        isNull(post.removedAt),
        not(invisibleAuthor(viewerId)),
        not(privatePostHidden(viewerId)),
      ),
    );
  const rowByPost = new Map(rows.map((row) => [row.postId, row]));
  const picked: RankSuggestion[] = [];
  const seen = new Set<string>();
  for (const item of scan) {
    if (picked.length >= FEED_RANK_SUGGESTION_LIMIT) break;
    const row = rowByPost.get(item.postId);
    if (!row || seen.has(row.card.id)) continue;
    seen.add(row.card.id);
    if (
      filters.gameHashtagKey &&
      !extractRankHashtagKeys([row.content]).includes(filters.gameHashtagKey)
    ) {
      continue;
    }
    picked.push(row.card);
  }
  // A followed author still takes a place: the list never refills until Refresh.
  return picked.filter(
    (card) => card.id !== viewerId && !card.viewerIsFollowing && !card.hasRequested,
  );
}

export type RankScope = "global" | "following" | "discover";

/**
 * The features one candidate post is scored from. Counts are raw — capping
 * and weighting are `scorePost`'s half, so the pure function stays the one
 * place the weights live. Topic overlaps are generic hashtag tokens, not
 * catalog keys: only the favorite-game overlap resolves against the catalog.
 */
export interface RankFeatures {
  /** Catalog game-hashtag overlap with the viewer's favorite games. */
  favoriteGameOverlap: number;
  /** Generic tag overlap with the viewer's reply-thread topics. */
  replyTopicOverlap: number;
  /** The viewer's recent likes on this author's posts. */
  authorLikedPosts: number;
  /** Generic tag overlap with posts the viewer recently liked. */
  likedTopicOverlap: number;
  /** Whether the viewer follows the author (or is the author). */
  followsAuthor: boolean;
  /** The viewer's recent reposts of this author's posts. */
  authorRepostedPosts: number;
  /** Generic tag overlap with posts the viewer recently reposted. */
  repostedTopicOverlap: number;
  /** Likes, reposts and replies by anyone but the author. */
  likeCount: number;
  repostCount: number;
  replyCount: number;
  /** Hours from the time-bucketed clock to the surfacing event. */
  eventAgeHours: number;
}

/** The tags scoring reads in these posts: the first few of each. */
const scoredTags = (contents: readonly string[]) =>
  new Set(contents.flatMap((text) => extractRankHashtagKeys([text], FEED_RANK_TAGS_PER_POST)));

/** What one candidate is scored on, for one viewer at the bucketed clock. */
export function rankFeaturesOf(
  candidate: RankCandidate,
  history: ViewerHistory,
  viewerId: string,
  now: Date,
): RankFeatures {
  const tags = [...scoredTags([candidate.content])];
  const overlap = (keys: Set<string>) => tags.filter((tag) => keys.has(tag)).length;
  return {
    favoriteGameOverlap: overlap(history.favoriteGameKeys),
    replyTopicOverlap: overlap(history.replyTopicKeys),
    authorLikedPosts: history.authorLikeCounts.get(candidate.authorId) ?? 0,
    likedTopicOverlap: overlap(history.likedTopicKeys),
    followsAuthor: candidate.authorId === viewerId || candidate.followed,
    authorRepostedPosts: history.authorRepostCounts.get(candidate.authorId) ?? 0,
    repostedTopicOverlap: overlap(history.repostedTopicKeys),
    likeCount: candidate.likeCount,
    repostCount: candidate.repostCount,
    replyCount: candidate.replyCount,
    eventAgeHours: Math.max((now.getTime() - candidate.eventAt.getTime()) / 3_600_000, 0),
  };
}

/**
 * The one scorer every ranked surface uses. Priority order, enforced by the
 * capped maxima: one favorite-game match (12) > the whole like category (7)
 * > the follow edge (5) > the repost category, the reply-topic interest, and
 * the popularity total (3 each). Author and topic affinity share one cap per
 * category, so matching both halves earns no more than saturating one. A
 * cold-start viewer (no history) scores on freshness, popularity, and the
 * diversity pass alone.
 */
export function scorePost(features: RankFeatures): number {
  const capped = (value: number, cap: number) => Math.min(Math.max(value, 0), cap) / cap;
  const likeAffinity =
    Math.min(
      capped(features.authorLikedPosts, FEED_RANK_CAP_AUTHOR_LIKES) +
        capped(features.likedTopicOverlap, FEED_RANK_CAP_LIKE_TOPIC),
      1,
    ) * FEED_RANK_WEIGHT_LIKE_AFFINITY;
  const repostAffinity =
    Math.min(
      capped(features.authorRepostedPosts, FEED_RANK_CAP_AUTHOR_REPOSTS) +
        capped(features.repostedTopicOverlap, FEED_RANK_CAP_REPOST_TOPIC),
      1,
    ) * FEED_RANK_WEIGHT_REPOST_AFFINITY;
  const popularity = Math.min(
    Math.log1p(Math.max(features.likeCount, 0)) * FEED_RANK_WEIGHT_POPULARITY_LIKE +
      Math.log1p(Math.max(features.repostCount, 0)) * FEED_RANK_WEIGHT_POPULARITY_REPOST +
      Math.log1p(Math.max(features.replyCount, 0)) * FEED_RANK_WEIGHT_POPULARITY_REPLY,
    FEED_RANK_CAP_POPULARITY,
  );
  const freshness =
    FEED_RANK_WEIGHT_FRESHNESS *
    Math.pow(0.5, Math.max(features.eventAgeHours, 0) / FEED_RANK_FRESHNESS_HALF_LIFE_HOURS);
  return (
    capped(features.favoriteGameOverlap, FEED_RANK_CAP_FAVORITE_GAME) *
      FEED_RANK_WEIGHT_FAVORITE_GAME +
    capped(features.replyTopicOverlap, FEED_RANK_CAP_REPLY_TOPIC) * FEED_RANK_WEIGHT_REPLY_TOPIC +
    likeAffinity +
    (features.followsAuthor ? FEED_RANK_WEIGHT_FOLLOW : 0) +
    repostAffinity +
    popularity +
    freshness
  );
}

/**
 * The recency clock, bucketed to the hour so scores never shift mid-scroll:
 * two builds inside one bucket score an identical pool identically, and the
 * frozen snapshot makes that stability hold across pages regardless.
 */
export function rankBucketedNow(now: Date = new Date()): Date {
  return new Date(
    Math.floor(now.getTime() / FEED_RANK_FRESHNESS_BUCKET_MS) * FEED_RANK_FRESHNESS_BUCKET_MS,
  );
}

/**
 * The repeated-author penalty, applied AFTER the pure score orders the pool:
 * each further post by an already-placed author keeps `1 / (1 + n * penalty)`
 * of its score, where n counts that author's posts already preceding it.
 * Mild, deterministic, and never a hard cap — no author is excluded, however
 * many posts they placed. Equal scores keep the order given. The pure score
 * above never knows about it.
 */
export function diversifyScores<T>(
  ordered: readonly T[],
  args: {
    authorOf: (item: T) => string;
    scoreOf: (item: T) => number;
  },
): T[] {
  const seen = new Map<string, number>();
  return [...ordered]
    .map((item) => {
      const author = args.authorOf(item);
      const repeats = seen.get(author) ?? 0;
      seen.set(author, repeats + 1);
      return { item, penalized: args.scoreOf(item) / (1 + repeats * FEED_RANK_AUTHOR_PENALTY) };
    })
    .sort((a, b) => b.penalized - a.penalized)
    .map((entry) => entry.item);
}

/**
 * The ranker's hashtag scan mirrors the client's linkifier
 * (`matchHashtag`/`matchUrl` in apps/web `linked-text.tsx`) so ranking never
 * trusts a token the renderer would not link: the tag charset is ASCII
 * `[a-zA-Z0-9_]` (`#foo_bar` is one valid tag), overlong tags are inert, and
 * the boundaries are Unicode-aware. A tag glued to a word (`a#doom`), after
 * a Unicode letter (`é#doom`), doubled (`##doom`), running into an accented
 * letter or hyphen (`#café`, `#doom-way` — wholly inert, never a prefix
 * match), or sitting inside an http(s) URL (`https://x/page#doom`, where the
 * URL match wins) yields nothing. No semantic text matching: a post without
 * the literal token carries no topic signal, however suggestive its words.
 */
const RANK_TAG_CHARACTER = /[a-zA-Z0-9_]/;
const RANK_UNICODE_WORD = /[\p{L}\p{M}\p{N}]/u;
/** Longest tag the scan recognizes — the client's hashtag ceiling. */
const RANK_TAG_MAX_LENGTH = SEARCH_QUERY_MAX_LENGTH - 1;

function isRankTagWordCharacter(character: string | undefined): boolean {
  return (
    character !== undefined &&
    (RANK_TAG_CHARACTER.test(character) || RANK_UNICODE_WORD.test(character))
  );
}

function isRankWordCharacter(character: string | undefined): boolean {
  return (
    character !== undefined &&
    (isAllowedUsernameCharset(character) || RANK_UNICODE_WORD.test(character))
  );
}

/** A span the URL match owns — hashtags inside one are fragments, not tags. */
interface UrlSpan {
  start: number;
  end: number;
}

/**
 * The http(s) spans a text's URL match would own, in code-point offsets.
 * Mirrors `matchUrl`'s start (a scheme not glued to a word) and extent (to
 * the next whitespace or delimiter) — enough that a `#fragment` inside one
 * never reads as a tag, exactly as the renderer treats it.
 */
function rankUrlSpans(characters: readonly string[]): UrlSpan[] {
  const spans: UrlSpan[] = [];
  const text = characters.join("");
  const scheme = /https?:\/\//gi;
  let match: RegExpExecArray | null;
  while ((match = scheme.exec(text)) !== null) {
    // RegExp offsets are UTF-16; the token scanner uses Unicode code points.
    const start = Array.from(text.slice(0, match.index)).length;
    if (isRankWordCharacter(characters[start - 1])) continue;
    let end = start + match[0].length;
    while (end < characters.length) {
      const character = characters[end];
      if (character === undefined || /[\s<>"\p{Cc}]/u.test(character)) break;
      end += 1;
    }
    spans.push({ start, end });
  }
  return spans;
}

function rankHashtagKeysIn(text: string, keys: Set<string>, maxKeys: number): void {
  // Code points, like the client's scan: a supplementary-plane letter is one
  // boundary character, never two surrogate halves.
  const characters = Array.from(text);
  const spans = rankUrlSpans(characters);
  let cursor = 0;
  while (cursor < characters.length) {
    if (characters[cursor] !== "#") {
      cursor += 1;
      continue;
    }
    if (spans.some((span) => cursor >= span.start && cursor < span.end)) {
      cursor += 1;
      continue;
    }
    const previous = characters[cursor - 1];
    if (previous === "#" || isRankTagWordCharacter(previous)) {
      cursor += 1;
      continue;
    }
    let end = cursor + 1;
    while (end < characters.length && RANK_TAG_CHARACTER.test(characters[end] ?? "")) end += 1;
    const tag = characters.slice(cursor + 1, end).join("");
    if (
      tag.length === 0 ||
      tag.length > RANK_TAG_MAX_LENGTH ||
      isRankWordCharacter(characters[end])
    ) {
      cursor += 1;
      continue;
    }
    keys.add(tag.toLowerCase());
    if (keys.size >= maxKeys) return;
    cursor = end;
  }
}

export function extractRankHashtagKeys(
  texts: Iterable<string | null | undefined>,
  maxKeys = 200,
): string[] {
  const keys = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    rankHashtagKeysIn(text, keys, maxKeys);
    if (keys.size >= maxKeys) break;
  }
  return [...keys];
}
