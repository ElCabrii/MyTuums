import { AppError } from "./errors.js";
import { isAllowedUsernameCharset } from "@my-tuums/auth/rules";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  isNull,
  lte,
  ne,
  not,
  notExists,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias, unionAll, type PgColumn } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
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
import { containsHashtag, containsText } from "./search-text.js";
import { textIn } from "./sql.js";
import { isForeignKeyViolation, withTransactionRetry } from "./transactions.js";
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
  likeCount: number;
  repostCount: number;
  replyCount: number;
}

const followsOf = (viewerId: string, authorId: SQLWrapper) =>
  sql<boolean>`exists (
    select 1 from ${follow}
    where ${follow.followingId} = ${authorId} and ${follow.followerId} = ${viewerId}
  )`;

const likeCountOf = (postId: SQLWrapper) =>
  sql<number>`(select count(*) from ${postLike} where ${postLike.postId} = ${postId})`;

const repostCountOf = (postId: SQLWrapper) =>
  sql<number>`(select count(*) from ${postRepost} where ${postRepost.postId} = ${postId})`;

const replyCountOf = (postId: SQLWrapper) =>
  sql<number>`(select count(*) from ${post} as reply where reply.parent_id = ${postId} and reply.deleted_at is null)`;

const rankReposter = alias(user, "rank_reposter");
const laterRepost = alias(postRepost, "later_repost");
const laterReposter = alias(user, "later_reposter");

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
    args.gameHashtagKey ? containsHashtag(post.content, args.gameHashtagKey) : undefined,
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
    ? sql`(${post.authorId} = ${args.viewerId} or ${followsOf(args.viewerId, post.authorId)})`
    : undefined;
}

/** The repost arm's actor filters: scope plus the reposter's own visibility. */
function rankReposterFilters(
  args: RankSource,
  repost: typeof postRepost | typeof laterRepost = postRepost,
  reposter: typeof rankReposter | typeof laterReposter = rankReposter,
) {
  return and(
    args.scope === "following"
      ? sql`(${repost.userId} = ${args.viewerId} or ${followsOf(args.viewerId, repost.userId)})`
      : undefined,
    not(invisibleAuthorOf(args.viewerId, reposter.id, reposter)),
    not(privateUserHiddenOf(args.viewerId, reposter)),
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
        // Inner-joined to `user`, so never an account tombstone's null.
        authorId: sql<string>`${post.authorId}`,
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
 * The repost arm: every post and reposter filter runs inside the derived
 * table, the latest visible amplification per original is chosen
 * (`position = 1`), and only then does the page keyset and its LIMIT apply. A
 * viral post therefore contributes one row, never its whole event log.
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
      authorId: sql<string>`${post.authorId}`.as("rank_author_id"),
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

/** Up to this many matches, a filtered continuation looks at them alone. */
const RARE_MATCH_LIMIT = 500;

/**
 * The chronological continuation past a frozen snapshot, one query.
 *
 * A post's event is its latest visible repost, or its own creation. Each arm
 * drops a row a later repost replaces, so a post cannot repeat on a later page,
 * and each has its own cursor, order and limit, so it can read its index newest
 * first and stop once the page is full. It still reads the rest of the history
 * when a page cannot fill (few people followed, few matches) or when Postgres
 * expects so few rows that sorting them all looks cheaper.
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
  /** No visible repost of this post, up to the snapshot, is later than the row's own event. */
  const latestEvent = (isLater: SQL) =>
    notExists(
      db
        .select({ one: sql`1` })
        .from(laterRepost)
        .innerJoin(laterReposter, eq(laterReposter.id, laterRepost.userId))
        .where(
          and(
            eq(laterRepost.postId, post.id),
            lte(laterRepost.createdAt, snapshot.createdAt),
            isLater,
            rankReposterFilters(source, laterRepost, laterReposter),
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
  // Following's follow filter already keeps its repost arm small.
  const matched = db.$with("rank_matched").as(
    db
      .select({ id: post.id })
      .from(post)
      .innerJoin(user, eq(user.id, post.authorId))
      .where(eligible)
      .limit(RARE_MATCH_LIMIT + 1),
  );
  const filtered = source.scope !== "following" && Boolean(source.q ?? source.gameHashtagKey);
  const commonOrMatched = (postId: PgColumn) =>
    filtered
      ? sql`((select count(*) from ${matched}) > ${RARE_MATCH_LIMIT} or ${postId} in (select id from ${matched}))`
      : undefined;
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
        latestEvent(sql`${laterRepost.createdAt} >= ${post.createdAt}`),
      ),
    )
    .orderBy(desc(post.createdAt), desc(post.id))
    .limit(args.limit);
  const reposted = db
    .select({
      postId: sql<string>`${postRepost.postId}`.as("rank_post_id"),
      reposterId: sql<string | null>`${postRepost.userId}`.as("reposter_id"),
      eventAt: sql<Date>`${postRepost.createdAt}`.mapWith(postRepost.createdAt).as("event_at"),
    })
    .from(postRepost)
    .innerJoin(rankReposter, eq(rankReposter.id, postRepost.userId))
    .innerJoin(post, eq(post.id, postRepost.postId))
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        eligible,
        commonOrMatched(postRepost.postId),
        rankReposterFilters(source),
        lte(postRepost.createdAt, snapshot.createdAt),
        beforeCursor(postRepost.createdAt, postRepost.postId),
        // A post newer than its repost is the authored arm's, when it can show it.
        not(
          sql`(${and(
            gt(post.createdAt, postRepost.createdAt),
            lte(post.createdAt, snapshot.createdAt),
            rankAuthoredScope(source),
          )})`,
        ),
        latestEvent(
          sql`(${laterRepost.createdAt}, ${laterRepost.userId}) > (${postRepost.createdAt}, ${postRepost.userId})`,
        ),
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
}

/**
 * The viewer's bounded history. The thread walk is one recursive query
 * (bounded to `FEED_RANK_THREAD_WALK_MAX_DEPTH`) instead of one query per
 * level.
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
        where post.id = any(${sql.param(parents)})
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
  // One connection serves the request, so every read here waits for the one before.
  const viewerHistory = await fetchViewerHistory(db, args.viewerId);
  if (args.gameSlug) {
    const [matched] = await db
      .select({ hashtagKey: game.hashtagKey })
      .from(game)
      .where(eq(game.slug, args.gameSlug))
      .limit(1);
    if (!matched) {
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
    const authored = await fetchAuthoredCandidates(db, armArgs);
    const reposts = await fetchRepostCandidates(db, armArgs);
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
      throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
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
      authorId: sql<string>`${post.authorId}`,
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
  likeCount: number;
  repostCount: number;
  replyCount: number;
  /** Hours from the time-bucketed clock to the surfacing event. */
  eventAgeHours: number;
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
 * many posts they placed. The pure score above never knows about it.
 */
export function diversifyScores<T>(
  ordered: readonly T[],
  args: {
    authorOf: (item: T) => string;
    scoreOf: (item: T) => number;
    keyOf: (item: T) => string;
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
    .sort((a, b) => b.penalized - a.penalized || (args.keyOf(a.item) < args.keyOf(b.item) ? -1 : 1))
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
