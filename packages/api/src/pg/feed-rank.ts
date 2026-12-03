import { ORPCError } from "@orpc/server";
import { and, desc, eq, gt, gte, isNull, lte, ne, not, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db/pg";
import {
  feedRankSnapshot,
  follow,
  followRequest,
  game,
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

/** The repost arm's actor filters: scope plus the reposter's own visibility. */
function rankReposterFilters(args: RankSource) {
  return and(
    args.scope === "following"
      ? sql`(${postRepost.userId} = ${args.viewerId} or exists (
          select 1 from ${follow}
          where ${follow.followingId} = ${postRepost.userId} and ${follow.followerId} = ${args.viewerId}
        ))`
      : undefined,
    not(invisibleAuthorOf(args.viewerId, rankReposter.id, rankReposter)),
    not(privateUserHiddenOf(args.viewerId, rankReposter)),
  );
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
    const rows = await db
      .select({
        postId: post.id,
        authorId: post.authorId,
        content: post.content,
        createdAt: post.createdAt,
        likeCount: likeCountOf(post.id),
        repostCount: repostCountOf(post.id),
        replyCount: replyCountOf(post.id),
      })
      .from(post)
      .innerJoin(user, eq(user.id, post.authorId))
      .where(
        and(
          rankPostFilters(args),
          rankAuthoredScope(args),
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

/**
 * The repost arm, exactly as `../feed-rank.ts`: every post and reposter filter
 * runs inside the derived table, the latest visible amplification per original
 * is chosen (`position = 1`), and only then does the page keyset and its LIMIT
 * apply. A viral post therefore contributes one row, never its whole event log.
 */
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
  const latestReposts = db
    .select({
      position: sql<number>`row_number() over (partition by ${post.id}
        order by ${postRepost.createdAt} desc, ${postRepost.userId} desc)`.as("position"),
      // A name no table in the correlated count subqueries carries, so a raw
      // `sql` reference to it resolves to this derived row, not to `post.id`.
      postId: sql<string>`${post.id}`.as("rank_post_id"),
      authorId: post.authorId,
      content: post.content,
      createdAt: post.createdAt,
      reposterId: sql<string>`${rankReposter.id}`.as("reposter_id"),
      eventAt: sql<Date>`${postRepost.createdAt}`.mapWith(postRepost.createdAt).as("event_at"),
    })
    .from(postRepost)
    .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
    .innerJoin(post, eq(post.id, postRepost.postId))
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(rankPostFilters(args), rankReposterFilters(args), gte(postRepost.createdAt, args.cutoff)),
    )
    .as("latest_rank_reposts");
  return collectRankCandidates(
    async (after) =>
      db
        .select({
          postId: latestReposts.postId,
          authorId: latestReposts.authorId,
          content: latestReposts.content,
          createdAt: latestReposts.createdAt,
          reposterId: latestReposts.reposterId,
          eventAt: latestReposts.eventAt,
          likeCount: likeCountOf(latestReposts.postId),
          repostCount: repostCountOf(latestReposts.postId),
          replyCount: replyCountOf(latestReposts.postId),
        })
        .from(latestReposts)
        .where(
          and(
            eq(latestReposts.position, 1),
            after
              ? sql`(${latestReposts.eventAt}, ${latestReposts.postId}) < (${sql.param(after.eventAt, postRepost.createdAt)}, ${after.postId})`
              : undefined,
          ),
        )
        .orderBy(desc(latestReposts.eventAt), desc(latestReposts.postId))
        .limit(FEED_RANK_POOL_LIMIT),
    args.gameHashtagKey,
  );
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
  // Each arm is reduced to one event per post BEFORE the union; an older
  // repost can therefore never surface a post by a second event. The union's
  // window then picks the later of the authored and reposted events, and the
  // cursor applies after that choice — D1's order exactly.
  const authored = db
    .select({
      postId: sql<string>`${post.id}`.as("rank_post_id"),
      reposterId: sql<string | null>`null`.as("reposter_id"),
      eventAt: sql<Date>`${post.createdAt}`.mapWith(post.createdAt).as("event_at"),
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(and(eligible, rankAuthoredScope(source), lte(post.createdAt, snapshot.createdAt)));
  const repostPage = db
    .select({
      postId: sql<string>`${post.id}`.as("rank_post_id"),
      reposterId: sql<string>`${postRepost.userId}`.as("reposter_id"),
      eventAt: sql<Date>`${postRepost.createdAt}`.mapWith(postRepost.createdAt).as("event_at"),
      position: sql<number>`row_number() over (partition by ${post.id}
        order by ${postRepost.createdAt} desc, ${postRepost.userId} desc)`.as("position"),
    })
    .from(postRepost)
    .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
    .innerJoin(post, eq(post.id, postRepost.postId))
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(eligible, rankReposterFilters(source), lte(postRepost.createdAt, snapshot.createdAt)),
    )
    .as("rank_continuation_reposts");
  const reposted = db
    .select({
      postId: repostPage.postId,
      reposterId: repostPage.reposterId,
      eventAt: repostPage.eventAt,
    })
    .from(repostPage)
    .where(eq(repostPage.position, 1));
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
    .where(
      and(
        eq(latest.position, 1),
        args.after
          ? sql`(${latest.eventAt}, ${latest.postId}) < (${new Date(args.after.eventAt)}, ${args.after.postId})`
          : undefined,
      ),
    )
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
  // One round trip for every scalar history signal. The JSON aggregates keep
  // the four bounded lists and the follow probe in one row, so the whole
  // history costs two statements: this one and the thread walk below.
  const history = await db.execute<{
    likes: { id: string; authorId: string; content: string }[];
    reposts: { id: string; authorId: string; content: string }[];
    favorites: string[];
    replies: { id: string; parentId: string | null }[];
    hasFollow: boolean;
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
      exists (select 1 from follow where follow.follower_id = ${viewerId}) as "hasFollow"`);

  const row = history.rows[0];
  const likes = row?.likes ?? [];
  const reposts = row?.reposts ?? [];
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
  const likedTopicKeys = new Set(
    extractRankHashtagKeys(
      likes.map((entry) => entry.content),
      FEED_RANK_HISTORY_LIMIT * 2,
    ),
  );
  const repostedTopicKeys = new Set(
    extractRankHashtagKeys(
      reposts.map((entry) => entry.content),
      FEED_RANK_HISTORY_LIMIT * 2,
    ),
  );

  let replyTopicKeys = new Set<string>();
  const parents = [...new Set(replies.map((reply) => reply.parentId).filter((id) => id !== null))];
  if (parents.length > 0) {
    // The second statement: each reply's ancestor chain plus the live content
    // of every node on it, so the root and immediate parent are read here and
    // a hidden ancestor simply contributes no topics.
    const ancestorRows = await db.execute<{
      start_id: string;
      id: string;
      parent_id: string | null;
      depth: number;
      content: string | null;
    }>(sql`
      with recursive ancestors(start_id, id, parent_id, depth) as (
        select post.id, post.id, post.parent_id, 0
        from post
        where post.id = any(${sql.param(parents)})
        union all
        select ancestors.start_id, parent.id, parent.parent_id, ancestors.depth + 1
        from ancestors
        join post parent on parent.id = ancestors.parent_id
        where ancestors.depth < ${FEED_RANK_THREAD_WALK_MAX_DEPTH}
      )
      select ancestors.start_id, ancestors.id, ancestors.parent_id, ancestors.depth,
        post.content as content
      from ancestors
      left join post on post.id = ancestors.id
      left join "user" on "user".id = post.author_id
      where post.id is null
        or (post.deleted_at is null and post.removed_at is null
          and not ${invisibleAuthor(viewerId)}
          and not ${privatePostHidden(viewerId)})`);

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
    replyTopicKeys = new Set(extractRankHashtagKeys(contents, FEED_RANK_HISTORY_LIMIT * 2));
  }

  return {
    authorLikeCounts,
    authorRepostCounts,
    favoriteGameKeys,
    replyTopicKeys,
    likedTopicKeys,
    repostedTopicKeys,
    hasAnyFollow: row?.hasFollow ?? false,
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

  args.observe?.(
    scored.map((entry) => ({
      postId: entry.candidate.postId,
      authorId: entry.candidate.authorId,
      features: entry.features,
      score: entry.score,
    })),
  );
  scored.sort((a, b) => b.score - a.score || (a.candidate.postId < b.candidate.postId ? -1 : 1));
  const ordered = diversifyScores(scored, {
    authorOf: (entry) => entry.candidate.authorId,
    scoreOf: (entry) => entry.score,
    keyOf: (entry) => entry.candidate.postId,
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
  // The follow and pending-request checks ride the same statement, so the
  // selection is one round trip before the suggestion cards are hydrated.
  const rows = await db
    .select({
      postId: post.id,
      authorId: post.authorId,
      content: post.content,
      followed: sql<boolean>`exists (
        select 1 from ${follow}
        where ${follow.followerId} = ${viewerId} and ${follow.followingId} = ${post.authorId}
      )`,
      requested: sql<boolean>`exists (
        select 1 from ${followRequest}
        where ${followRequest.requesterId} = ${viewerId}
          and ${followRequest.targetId} = ${post.authorId}
      )`,
    })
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
  const picked: { authorId: string; followed: boolean; requested: boolean }[] = [];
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
    picked.push({ authorId: row.authorId, followed: row.followed, requested: row.requested });
  }
  return picked
    .filter((entry) => entry.authorId !== viewerId && !entry.followed && !entry.requested)
    .map((entry) => entry.authorId);
}
