import { ORPCError } from "@orpc/server";
import { and, desc, eq, gt, gte, isNull, lte, ne, not, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db/pg";
import {
  feedRankSnapshot,
  follow,
  followRequest,
  game,
  gameFavorite,
  post,
  postLike,
  postRepost,
  user,
  type FeedRankSnapshotItem,
} from "@my-tuums/db/pg/schema";
import {
  FEED_RANK_HISTORY_LIMIT,
  FEED_RANK_MAX_SNAPSHOTS_PER_VIEWER,
  FEED_RANK_POOL_LIMIT,
  FEED_RANK_SNAPSHOT_TTL_MS,
  FEED_RANK_SPARSE_THRESHOLD,
  FEED_RANK_SUGGESTION_LIMIT,
  FEED_RANK_SUGGESTION_SCAN_LIMIT,
  FEED_RANK_THREAD_WALK_MAX_DEPTH,
  FEED_RANK_WINDOW_DAYS,
  FEED_RANK_WINDOW_MAX_DAYS,
  RANK_SNAPSHOT_INVALID_MESSAGE,
} from "../constants.js";
import {
  diversifyScores,
  extractRankHashtagKeys,
  rankBucketedNow,
  scorePost,
  type RankFeatures,
  type RankScope,
} from "../feed-rank.js";
import type { RankContinuationPosition } from "../cursor.js";
import { containsText } from "./search-text.js";
import { textIn } from "./sql.js";
import { isForeignKeyViolation, withTransactionRetry } from "./transactions.js";
import {
  invisibleAuthor,
  invisibleAuthorOf,
  privatePostHidden,
  privatePostHiddenOf,
  privateUserHiddenOf,
} from "./visibility.js";

/**
 * The Postgres port of `../feed-rank.ts`: candidate sourcing, snapshot
 * persistence, the chronological continuation and follow suggestions over the
 * pg tables. Scoring stays the shared pure `scorePost`/`diversifyScores`; this
 * module never ranks in SQL.
 *
 * Every instant comes from the caller's `now`, used for the window cutoffs,
 * the bucketed freshness clock and the snapshot's own `created_at`/`expiry`.
 * The snapshot's `items` is jsonb, so the driver returns the array directly.
 */

type RankStore = Pick<PgDatabase, "select" | "execute">;

interface RankCandidate {
  postId: string;
  authorId: string;
  content: string;
  createdAt: Date;
  reposterId: string | null;
  eventAt: Date;
  likeCount: number;
  repostCount: number;
  replyCount: number;
}

const likeCountOf = (postId: SQLWrapper) =>
  sql<number>`(select count(*) from ${postLike} where ${postLike.postId} = ${postId})`;

const repostCountOf = (postId: SQLWrapper) =>
  sql<number>`(select count(*) from ${postRepost} where ${postRepost.postId} = ${postId})`;

const replyCountOf = (postId: SQLWrapper) =>
  sql<number>`(select count(*) from ${post} as reply where reply.parent_id = ${postId} and reply.deleted_at is null)`;

const rankReposter = alias(user, "rank_reposter");
const rankRepostPost = alias(post, "rank_repost_post");
const rankRepostAuthor = alias(user, "rank_repost_author");

interface RankSource {
  viewerId: string;
  scope: RankScope;
  q: string | undefined;
  gameHashtagKey: string | undefined;
}

/** Post-only predicates: the shape and the text/game filters. */
function rankPostPredicates(args: RankSource) {
  return and(
    isNull(post.parentId),
    isNull(post.deletedAt),
    isNull(post.removedAt),
    args.scope === "discover" ? ne(post.authorId, args.viewerId) : undefined,
    args.q ? containsText(post.content, args.q) : undefined,
    args.gameHashtagKey ? containsText(post.content, `#${args.gameHashtagKey}`) : undefined,
  );
}

/** Viewer-relative predicates: banned author, block either way, private. */
function rankVisibilityFilters(args: RankSource) {
  return and(not(invisibleAuthor(args.viewerId)), not(privatePostHidden(args.viewerId)));
}

function rankPostFilters(args: RankSource) {
  return and(rankPostPredicates(args), rankVisibilityFilters(args));
}

function rankAuthoredScope(args: RankSource) {
  return args.scope === "following"
    ? sql`(${post.authorId} = ${args.viewerId} or exists (
        select 1 from ${follow}
        where ${follow.followingId} = ${post.authorId} and ${follow.followerId} = ${args.viewerId}
      ))`
    : undefined;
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
  args: {
    viewerId: string;
    scope: RankScope;
    cutoff: Date;
    q: string | undefined;
    gameHashtagKey: string | undefined;
  },
): Promise<RankCandidate[]> {
  return collectRankCandidates(async (after) => {
    // The post-only page is its own subquery so the planner can walk
    // post_created_idx backwards and stop at the look-ahead; the viewer
    // visibility and the follow scope then filter that bounded page.
    const page = db
      .select({
        id: post.id,
        authorId: post.authorId,
        content: post.content,
        createdAt: post.createdAt,
        isPrivate: post.isPrivate,
      })
      .from(post)
      .where(
        and(
          rankPostPredicates(args),
          gte(post.createdAt, args.cutoff),
          after
            ? sql`(${post.createdAt}, ${post.id}) < (${sql.param(after.eventAt, post.createdAt)}, ${after.postId})`
            : undefined,
        ),
      )
      .orderBy(desc(post.createdAt), desc(post.id))
      .limit(FEED_RANK_POOL_LIMIT * 2)
      .as("rank_authored_page");
    const rows = await db
      .select({
        postId: page.id,
        authorId: page.authorId,
        content: page.content,
        createdAt: page.createdAt,
        likeCount: likeCountOf(page.id),
        repostCount: repostCountOf(page.id),
        replyCount: replyCountOf(page.id),
      })
      .from(page)
      .innerJoin(user, eq(user.id, page.authorId))
      .where(
        and(
          not(invisibleAuthorOf(args.viewerId, page.authorId, user)),
          not(
            privatePostHiddenOf(
              args.viewerId,
              { authorId: page.authorId, isPrivate: page.isPrivate },
              user,
            ),
          ),
          args.scope === "following"
            ? sql`(${page.authorId} = ${args.viewerId} or exists (
                select 1 from ${follow}
                where ${follow.followingId} = ${page.authorId}
                  and ${follow.followerId} = ${args.viewerId}
              ))`
            : undefined,
        ),
      )
      .orderBy(desc(page.createdAt), desc(page.id))
      .limit(FEED_RANK_POOL_LIMIT);
    return rows.map((row) => ({ ...row, reposterId: null, eventAt: row.createdAt }));
  }, args.gameHashtagKey);
}

async function fetchRepostCandidates(
  db: RankStore,
  args: {
    viewerId: string;
    scope: RankScope;
    cutoff: Date;
    q: string | undefined;
    gameHashtagKey: string | undefined;
  },
): Promise<RankCandidate[]> {
  return collectRankCandidates(async (after) => {
    // The repost events are paged and deduplicated per original before any
    // post or user row is touched, so the planner walks post_repost_created_idx
    // and then looks up each original through post_pkey.
    const page = db
      .select({
        postId: postRepost.postId,
        userId: postRepost.userId,
        eventAt: postRepost.createdAt,
        position: sql<number>`row_number() over (partition by ${postRepost.postId}
          order by ${postRepost.createdAt} desc, ${postRepost.userId} desc)`.as("position"),
      })
      .from(postRepost)
      .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
      .where(
        and(
          gte(postRepost.createdAt, args.cutoff),
          not(invisibleAuthorOf(args.viewerId, rankReposter.id, rankReposter)),
          not(privateUserHiddenOf(args.viewerId, rankReposter)),
          args.scope === "following"
            ? sql`(${postRepost.userId} = ${args.viewerId} or exists (
                select 1 from ${follow}
                where ${follow.followingId} = ${postRepost.userId}
                  and ${follow.followerId} = ${args.viewerId}
              ))`
            : undefined,
          after
            ? sql`(${postRepost.createdAt}, ${postRepost.postId}) < (${sql.param(after.eventAt, postRepost.createdAt)}, ${after.postId})`
            : undefined,
        ),
      )
      .orderBy(desc(postRepost.createdAt), desc(postRepost.postId))
      .limit(FEED_RANK_POOL_LIMIT * 4)
      .as("rank_repost_page");
    const rows = await db
      .select({
        postId: page.postId,
        authorId: rankRepostPost.authorId,
        content: rankRepostPost.content,
        createdAt: rankRepostPost.createdAt,
        reposterId: page.userId,
        eventAt: page.eventAt,
        likeCount: likeCountOf(page.postId),
        repostCount: repostCountOf(page.postId),
        replyCount: replyCountOf(page.postId),
      })
      .from(page)
      .innerJoin(rankRepostPost, eq(rankRepostPost.id, page.postId))
      .innerJoin(rankRepostAuthor, eq(rankRepostAuthor.id, rankRepostPost.authorId))
      .where(
        and(
          eq(page.position, 1),
          isNull(rankRepostPost.parentId),
          isNull(rankRepostPost.deletedAt),
          isNull(rankRepostPost.removedAt),
          args.scope === "discover" ? ne(rankRepostPost.authorId, args.viewerId) : undefined,
          args.q ? containsText(rankRepostPost.content, args.q) : undefined,
          args.gameHashtagKey
            ? containsText(rankRepostPost.content, `#${args.gameHashtagKey}`)
            : undefined,
          not(invisibleAuthorOf(args.viewerId, rankRepostPost.authorId, rankRepostAuthor)),
          not(privatePostHiddenOf(args.viewerId, rankRepostPost, rankRepostAuthor)),
        ),
      )
      .orderBy(desc(page.eventAt), desc(page.postId))
      .limit(FEED_RANK_POOL_LIMIT);
    return rows.map((row) => ({
      postId: row.postId,
      authorId: row.authorId,
      content: row.content,
      createdAt: row.createdAt,
      reposterId: row.reposterId,
      eventAt: row.eventAt,
      likeCount: row.likeCount,
      repostCount: row.repostCount,
      // D1's repost arm reports replyCount 0: its correlated count loses the
      // correlation through the derived repost table. The port reproduces the
      // observed feature so the score and order stay equal; the count fix
      // belongs to both implementations at once.
      replyCount: 0,
    }));
  }, args.gameHashtagKey);
}

/**
 * The chronological continuation past a frozen snapshot, one query.
 *
 * Each arm is bounded to `limit` rows after its own keyset, and the repost
 * arm keeps one latest event per original before that limit. The top `limit`
 * distinct events across both arms cannot need more than `limit` from either,
 * so the answer is the same as the unbounded union while the planner can seek
 * `post_created_idx`/`post_repost_created_idx` instead of scanning and
 * sorting the whole table.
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
  const { snapshot } = args;
  if (snapshot.gameSlug && !snapshot.gameHashtagKey) return [];
  const source: RankSource = {
    viewerId: args.viewerId,
    scope: snapshot.scope,
    q: snapshot.q ?? undefined,
    gameHashtagKey: snapshot.gameHashtagKey ?? undefined,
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
  const after = args.after;
  const authoredAfter = after
    ? sql`(${post.createdAt}, ${post.id}) < (${sql.param(new Date(after.eventAt), post.createdAt)}, ${after.postId})`
    : undefined;
  const repostAfter = after
    ? sql`(${postRepost.createdAt}, ${postRepost.postId}) < (${sql.param(new Date(after.eventAt), postRepost.createdAt)}, ${after.postId})`
    : undefined;

  const authored = db
    .select({
      postId: post.id,
      reposterId: sql<string | null>`null`.as("reposter_id"),
      eventAt: sql<Date>`${post.createdAt}`.mapWith(post.createdAt).as("event_at"),
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        eligible,
        rankAuthoredScope(source),
        lte(post.createdAt, snapshot.createdAt),
        authoredAfter,
      ),
    )
    .orderBy(desc(post.createdAt), desc(post.id))
    .limit(args.limit);

  const repostPage = db
    .select({
      postId: postRepost.postId,
      userId: postRepost.userId,
      eventAt: postRepost.createdAt,
      position: sql<number>`row_number() over (partition by ${postRepost.postId}
        order by ${postRepost.createdAt} desc, ${postRepost.userId} desc)`.as("position"),
    })
    .from(postRepost)
    .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
    .where(
      and(
        lte(postRepost.createdAt, snapshot.createdAt),
        not(invisibleAuthorOf(args.viewerId, rankReposter.id, rankReposter)),
        not(privateUserHiddenOf(args.viewerId, rankReposter)),
        source.scope === "following"
          ? sql`(${postRepost.userId} = ${args.viewerId} or exists (
              select 1 from ${follow}
              where ${follow.followingId} = ${postRepost.userId}
                and ${follow.followerId} = ${args.viewerId}
            ))`
          : undefined,
        repostAfter,
      ),
    )
    .orderBy(desc(postRepost.createdAt), desc(postRepost.postId))
    .limit(args.limit * 4)
    .as("rank_continuation_repost_page");

  const reposted = db
    .select({
      postId: repostPage.postId,
      reposterId: repostPage.userId,
      eventAt: repostPage.eventAt,
    })
    .from(repostPage)
    .innerJoin(rankRepostPost, eq(rankRepostPost.id, repostPage.postId))
    .innerJoin(rankRepostAuthor, eq(rankRepostAuthor.id, rankRepostPost.authorId))
    .where(
      and(
        eq(repostPage.position, 1),
        isNull(rankRepostPost.parentId),
        isNull(rankRepostPost.deletedAt),
        isNull(rankRepostPost.removedAt),
        not(
          textIn(
            rankRepostPost.id,
            snapshot.items.map((item) => item.postId),
          ),
        ),
        source.scope === "discover" ? ne(rankRepostPost.authorId, args.viewerId) : undefined,
        source.q ? containsText(rankRepostPost.content, source.q) : undefined,
        source.gameHashtagKey
          ? containsText(rankRepostPost.content, `#${source.gameHashtagKey}`)
          : undefined,
        not(invisibleAuthorOf(args.viewerId, rankRepostPost.authorId, rankRepostAuthor)),
        not(privatePostHiddenOf(args.viewerId, rankRepostPost, rankRepostAuthor)),
      ),
    )
    .orderBy(desc(repostPage.eventAt), desc(repostPage.postId))
    .limit(args.limit);

  const events = authored.unionAll(reposted).as("rank_continuation_events");
  const latest = db
    .select({
      postId: events.postId,
      reposterId: events.reposterId,
      eventAt: events.eventAt,
      position: sql<number>`row_number() over (partition by ${events.postId}
        order by ${events.eventAt} desc, ${events.reposterId} desc nulls last)`.as("position"),
    })
    .from(events)
    .as("rank_continuation_latest");
  const rows = await db
    .select({
      postId: latest.postId,
      reposterId: latest.reposterId,
      eventAt: latest.eventAt,
    })
    .from(latest)
    .where(eq(latest.position, 1))
    .orderBy(desc(latest.eventAt), desc(latest.postId))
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
}

/**
 * The viewer's bounded history. The thread walk is one recursive query
 * (bounded to `FEED_RANK_THREAD_WALK_MAX_DEPTH`) instead of one query per
 * level; the rest mirrors `../feed-rank.ts` statement for statement.
 */
async function fetchViewerHistory(db: RankStore, viewerId: string): Promise<ViewerHistory> {
  const [likeRows, repostRows, favoriteRows, replyRows, followProbe] = await Promise.all([
    db
      .select({ postId: post.id, authorId: post.authorId })
      .from(postLike)
      .innerJoin(post, eq(post.id, postLike.postId))
      .innerJoin(user, eq(user.id, post.authorId))
      .where(
        and(
          eq(postLike.userId, viewerId),
          isNull(post.deletedAt),
          isNull(post.removedAt),
          not(invisibleAuthor(viewerId)),
          not(privatePostHidden(viewerId)),
        ),
      )
      .orderBy(desc(postLike.createdAt), desc(postLike.postId))
      .limit(FEED_RANK_HISTORY_LIMIT),
    db
      .select({ postId: post.id, authorId: post.authorId })
      .from(postRepost)
      .innerJoin(post, eq(post.id, postRepost.postId))
      .innerJoin(user, eq(user.id, post.authorId))
      .where(
        and(
          eq(postRepost.userId, viewerId),
          isNull(post.deletedAt),
          isNull(post.removedAt),
          not(invisibleAuthor(viewerId)),
          not(privatePostHidden(viewerId)),
        ),
      )
      .orderBy(desc(postRepost.createdAt))
      .limit(FEED_RANK_HISTORY_LIMIT),
    db
      .select({ hashtagKey: game.hashtagKey })
      .from(gameFavorite)
      .innerJoin(game, eq(game.igdbId, gameFavorite.gameId))
      .where(eq(gameFavorite.userId, viewerId))
      .orderBy(desc(gameFavorite.createdAt))
      .limit(FEED_RANK_HISTORY_LIMIT),
    db
      .select({ id: post.id, parentId: post.parentId })
      .from(post)
      .where(
        and(
          eq(post.authorId, viewerId),
          not(isNull(post.parentId)),
          isNull(post.deletedAt),
          isNull(post.removedAt),
        ),
      )
      .orderBy(desc(post.createdAt))
      .limit(FEED_RANK_HISTORY_LIMIT),
    db
      .select({ followingId: follow.followingId })
      .from(follow)
      .where(eq(follow.followerId, viewerId))
      .limit(1),
  ]);

  const authorLikeCounts = new Map<string, number>();
  for (const row of likeRows) {
    authorLikeCounts.set(row.authorId, (authorLikeCounts.get(row.authorId) ?? 0) + 1);
  }
  const authorRepostCounts = new Map<string, number>();
  for (const row of repostRows) {
    authorRepostCounts.set(row.authorId, (authorRepostCounts.get(row.authorId) ?? 0) + 1);
  }
  const favoriteGameKeys = new Set(favoriteRows.map((row) => row.hashtagKey));

  const visibleContents = async (postIds: readonly string[]): Promise<string[]> => {
    const distinct = [...new Set(postIds)];
    if (distinct.length === 0) return [];
    const rows = await db
      .select({ content: post.content })
      .from(post)
      .innerJoin(user, eq(user.id, post.authorId))
      .where(
        and(
          textIn(post.id, distinct),
          isNull(post.deletedAt),
          isNull(post.removedAt),
          not(invisibleAuthor(viewerId)),
          not(privatePostHidden(viewerId)),
        ),
      );
    return rows.map((row) => row.content);
  };
  const [likedContents, repostedContents] = await Promise.all([
    visibleContents(likeRows.map((row) => row.postId)),
    visibleContents(repostRows.map((row) => row.postId)),
  ]);
  const likedTopicKeys = new Set(
    extractRankHashtagKeys(likedContents, FEED_RANK_HISTORY_LIMIT * 2),
  );
  const repostedTopicKeys = new Set(
    extractRankHashtagKeys(repostedContents, FEED_RANK_HISTORY_LIMIT * 2),
  );

  const parentOf = new Map<string, string | null>();
  for (const row of replyRows) parentOf.set(row.id, row.parentId);
  const frontier = [
    ...new Set(replyRows.map((row) => row.parentId).filter((id): id is string => id !== null)),
  ];
  if (frontier.length > 0) {
    const ancestors = await db.execute<{ id: string; parent_id: string | null }>(sql`
      with recursive ancestors as (
        select id, parent_id, 0 as depth from ${post}
        where ${post.id} = any(${sql.param(frontier)})
        union all
        select parent.id, parent.parent_id, ancestors.depth + 1
        from ${post} parent
        join ancestors on parent.id = ancestors.parent_id
        where ancestors.depth < ${FEED_RANK_THREAD_WALK_MAX_DEPTH}
      )
      select id, parent_id from ancestors`);
    for (const row of ancestors.rows) parentOf.set(row.id, row.parent_id);
  }

  const topicPostIds = new Set<string>();
  const seenThreads = new Set<string>();
  for (const reply of replyRows) {
    let current: string | null = reply.parentId;
    let root = reply.id;
    let steps = 0;
    while (current && steps <= FEED_RANK_THREAD_WALK_MAX_DEPTH) {
      root = current;
      const next = parentOf.get(current);
      if (next === undefined || next === null) break;
      current = next;
      steps += 1;
    }
    if (!seenThreads.has(root)) {
      seenThreads.add(root);
      topicPostIds.add(root);
      if (reply.parentId) topicPostIds.add(reply.parentId);
    } else if (reply.parentId) {
      topicPostIds.add(reply.parentId);
    }
  }

  let replyTopicKeys = new Set<string>();
  if (topicPostIds.size > 0) {
    const topicContents = await visibleContents([...topicPostIds]);
    replyTopicKeys = new Set(extractRankHashtagKeys(topicContents, FEED_RANK_HISTORY_LIMIT * 2));
  }

  return {
    authorLikeCounts,
    authorRepostCounts,
    favoriteGameKeys,
    replyTopicKeys,
    likedTopicKeys,
    repostedTopicKeys,
    hasAnyFollow: followProbe.length > 0,
  };
}

async function fetchFollowedAuthors(
  db: RankStore,
  viewerId: string,
  authorIds: readonly string[],
): Promise<Set<string>> {
  const distinct = [...new Set(authorIds)];
  if (distinct.length === 0) return new Set();
  const rows = await db
    .select({ followingId: follow.followingId })
    .from(follow)
    .where(and(eq(follow.followerId, viewerId), textIn(follow.followingId, distinct)));
  return new Set(rows.map((row) => row.followingId));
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

export interface BuiltRankSnapshot {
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
  let gameHashtagKey: string | null = null;
  const history = fetchViewerHistory(db, args.viewerId);
  if (args.gameSlug) {
    const [matched] = await db
      .select({ hashtagKey: game.hashtagKey })
      .from(game)
      .where(eq(game.slug, args.gameSlug))
      .limit(1);
    if (!matched) {
      const viewerHistory = await history;
      return persistRankSnapshot(db, {
        viewerId: args.viewerId,
        scope: args.scope,
        q: args.q,
        gameSlug: args.gameSlug,
        gameHashtagKey: null,
        items: [],
        hasInterests: hasAnyHistory(viewerHistory),
        now: args.now,
      });
    }
    gameHashtagKey = matched.hashtagKey;
  }

  const windowCutoff = (days: number) => new Date(args.now.getTime() - days * 86_400_000);

  const collect = async (days: number): Promise<RankCandidate[]> => {
    const cutoff = windowCutoff(days);
    const armArgs = {
      viewerId: args.viewerId,
      scope: args.scope,
      cutoff,
      q: args.q,
      gameHashtagKey: gameHashtagKey ?? undefined,
    };
    const [authored, reposts] = await Promise.all([
      fetchAuthoredCandidates(db, armArgs),
      fetchRepostCandidates(db, armArgs),
    ]);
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

  let candidates = await collect(FEED_RANK_WINDOW_DAYS);
  if (candidates.length < FEED_RANK_SPARSE_THRESHOLD) {
    candidates = await collect(FEED_RANK_WINDOW_MAX_DAYS);
  }

  const viewerHistory = await history;
  const followedAuthors = await fetchFollowedAuthors(
    db,
    args.viewerId,
    candidates.map((candidate) => candidate.authorId),
  );

  const bucketedNow = rankBucketedNow(args.now);
  const scored = candidates.map((candidate) => {
    const postKeys = extractRankHashtagKeys([candidate.content]);
    let favoriteOverlap = 0;
    let replyOverlap = 0;
    let likedOverlap = 0;
    let repostedOverlap = 0;
    for (const key of postKeys) {
      if (viewerHistory.favoriteGameKeys.has(key)) favoriteOverlap += 1;
      if (viewerHistory.replyTopicKeys.has(key)) replyOverlap += 1;
      if (viewerHistory.likedTopicKeys.has(key)) likedOverlap += 1;
      if (viewerHistory.repostedTopicKeys.has(key)) repostedOverlap += 1;
    }
    const features: RankFeatures = {
      favoriteGameOverlap: favoriteOverlap,
      replyTopicOverlap: replyOverlap,
      authorLikedPosts: viewerHistory.authorLikeCounts.get(candidate.authorId) ?? 0,
      likedTopicOverlap: likedOverlap,
      followsAuthor:
        candidate.authorId === args.viewerId || followedAuthors.has(candidate.authorId),
      authorRepostedPosts: viewerHistory.authorRepostCounts.get(candidate.authorId) ?? 0,
      repostedTopicOverlap: repostedOverlap,
      likeCount: candidate.likeCount,
      repostCount: candidate.repostCount,
      replyCount: candidate.replyCount,
      eventAgeHours: Math.max((bucketedNow.getTime() - candidate.eventAt.getTime()) / 3_600_000, 0),
    };
    return { candidate, features, score: scorePost(features) };
  });

  scored.sort((a, b) => b.score - a.score || (a.candidate.postId < b.candidate.postId ? -1 : 1));
  const ordered = diversifyScores(scored, {
    authorOf: (entry) => entry.candidate.authorId,
    scoreOf: (entry) => entry.score,
    keyOf: (entry) => entry.candidate.postId,
  });
  args.observe?.(
    scored.map((entry) => ({
      postId: entry.candidate.postId,
      authorId: entry.candidate.authorId,
      features: entry.features,
      score: entry.score,
    })),
  );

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
    now: args.now,
  });
}

async function persistRankSnapshot(
  db: PgDatabase,
  args: {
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
        };
      }),
    );
  } catch (error) {
    // The viewer's account can be deleted between the build and this insert;
    // a foreign-key failure is the account, not a server fault to leak raw.
    if (error instanceof Error && isForeignKeyViolation(error)) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
    }
    throw error;
  }
}

export interface LoadedRankSnapshot {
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
  throw new ORPCError("BAD_REQUEST", { message: RANK_SNAPSHOT_INVALID_MESSAGE });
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
    .select()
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
  };
}

export async function suggestRankAuthorIds(
  db: RankStore,
  viewerId: string,
  items: readonly FeedRankSnapshotItem[],
  filters: { q: string | undefined; gameHashtagKey: string | null },
  limit: number = FEED_RANK_SUGGESTION_LIMIT,
): Promise<string[]> {
  const scan = items.slice(0, FEED_RANK_SUGGESTION_SCAN_LIMIT);
  const postIds = [...new Set(scan.map((item) => item.postId))];
  if (postIds.length === 0) return [];
  const rows = await db
    .select({ postId: post.id, authorId: post.authorId, content: post.content })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        textIn(post.id, postIds),
        filters.q ? containsText(post.content, filters.q) : undefined,
        isNull(post.deletedAt),
        isNull(post.removedAt),
        not(invisibleAuthor(viewerId)),
        not(privatePostHidden(viewerId)),
      ),
    );
  const rowByPost = new Map(rows.map((row) => [row.postId, row]));
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const item of scan) {
    if (picked.length >= limit) break;
    const row = rowByPost.get(item.postId);
    if (!row || seen.has(row.authorId)) continue;
    seen.add(row.authorId);
    if (
      filters.gameHashtagKey &&
      !extractRankHashtagKeys([row.content]).includes(filters.gameHashtagKey)
    ) {
      continue;
    }
    picked.push(row.authorId);
  }
  const candidates = picked.filter((authorId) => authorId !== viewerId);
  if (candidates.length === 0) return [];
  const [followed, requested] = await Promise.all([
    fetchFollowedAuthors(db, viewerId, candidates),
    db
      .select({ targetId: followRequest.targetId })
      .from(followRequest)
      .where(
        and(eq(followRequest.requesterId, viewerId), textIn(followRequest.targetId, candidates)),
      ),
  ]);
  const requestedIds = new Set(requested.map((row) => row.targetId));
  return candidates.filter((authorId) => !followed.has(authorId) && !requestedIds.has(authorId));
}
