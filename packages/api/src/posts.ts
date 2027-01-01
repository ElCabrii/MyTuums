import { AppError } from "./errors.js";
import { and, desc, eq, isNull, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { SelectResultFields } from "drizzle-orm/query-builders/select.types";
import type { PgDatabase } from "@my-tuums/db";
import { post, postBookmark, postLike, postRepost, user } from "@my-tuums/db/schema";
import { z } from "zod";
import {
  POST_PAGE_SIZE,
  POST_PAGE_SIZE_MAX,
  THREAD_ANCESTOR_MAX,
  THREAD_REPLY_BRANCH_INITIAL_SIZE,
  THREAD_REPLY_BRANCH_CHILD_FANOUT,
  THREAD_REPLY_BRANCH_DESCENDANT_BUDGET,
  THREAD_REPLY_BRANCH_MAX_DEPTH,
  RANK_SNAPSHOT_INVALID_MESSAGE,
} from "./constants.js";
import {
  createCursorCodec,
  createEventCursorCodec,
  createRankCursorCodec,
  type RankContinuationPosition,
} from "./cursor.js";
import {
  buildRankSnapshot,
  extractRankHashtagKeys,
  findGameTag,
  inFollowing,
  loadRankSnapshot,
  rankContinuation,
  readFollowedIds,
  suggestRankAuthors,
  type LoadedRankSnapshot,
  type RankScope,
  type RankSuggestion,
} from "./feed-rank.js";
import { gameMentionsFor } from "./games.js";
import { postMatchCardSelection, type PostMatchCard } from "./match-card.js";
import {
  outerPost,
  postAttachments,
  postAttachmentsSelection,
  type PostAttachment,
} from "./post-media.js";
import { keysetPage } from "./pagination.js";
import { containsHashtag, containsPostText } from "./search-text.js";
import { runSql, textIn } from "./sql.js";
import { postSteamGameCardSelection, type PostSteamGameCard } from "./steam-game-card.js";
import { viewerIsFollowing } from "./users.js";
import {
  invisibleAuthor,
  invisibleAuthorOf,
  privatePostHidden,
  privatePostHiddenOf,
  privateUserHiddenOf,
} from "./visibility.js";
import { selectReplyBranch, type ReplyBranchNode } from "./reply-branch.js";

/**
 * The read half of the post API: the shared projection, every chronological
 * list mode except ranked, the merged home-feed event timeline, reply
 * continuations and the thread. Ranked feeds live in `feed-rank.ts`.
 *
 * The driver returns
 * `jsonb` already parsed and `count(*)` already a number (one int8 parser in
 * `packages/db/src/index.ts`). Times are `timestamptz(3)`, so a cursor
 * keeps milliseconds and no row is skipped or repeated at a tied boundary.
 */

const postCursor = createCursorCodec(z.uuid());
const postFeedCursor = createEventCursorCodec(z.uuid());
const postRankCursor = createRankCursorCodec();

const parentPost = alias(post, "parent_post");
const parentAuthor = alias(user, "parent_author");
const quotedPostTable = alias(post, "quoted_post");
const quotedAuthor = alias(user, "quoted_author");

const PARENT_EXCERPT_LENGTH = 140;

/** Entries a ranked page reads beyond its size, to cover posts hidden since the build. */
const RANKED_PAGE_MARGIN = 5;

export interface PreviewAuthor {
  id: string;
  name: string | null;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
}

export interface ParentPreview {
  id: string;
  excerpt: string | null;
  truncated: boolean;
  removed: boolean;
  author: PreviewAuthor;
}

export interface QuotedPreview {
  id: string;
  content: string | null;
  removed: boolean;
  deleted: boolean;
  removedReason: string | null;
  attachments: PostAttachment[];
  /** Riot, CS2 or Dota 2. The API answers each under a name of its own. */
  matchCard: PostMatchCard | null;
  steamGameCard: PostSteamGameCard | null;
  author: PreviewAuthor;
}

/** The preview author card shared by the parent and quote projections. */
const previewAuthor = (a: typeof parentAuthor | typeof quotedAuthor) =>
  sql`jsonb_build_object(
    'id', ${a.id},
    'name', ${a.name},
    'username', ${a.username},
    'displayUsername', ${a.displayUsername},
    'image', ${a.image}
  )`;

/** The compact immediate-parent context a reply feed row carries. */
function parentPreview(viewerId: string | null): SQL<ParentPreview | null> {
  return sql<ParentPreview | null>`(
    select jsonb_build_object(
      'id', ${parentPost.id},
      'excerpt', case
        when ${parentPost.removedAt} is not null then null
        else substr(${parentPost.content}, 1, ${PARENT_EXCERPT_LENGTH})
      end,
      'truncated', (${parentPost.removedAt} is null
        and length(${parentPost.content}) > ${PARENT_EXCERPT_LENGTH}),
      'removed', (${parentPost.removedAt} is not null),
      'author', ${previewAuthor(parentAuthor)}
    )
    from ${post} as parent_post
    inner join ${user} as parent_author on ${parentAuthor.id} = ${parentPost.authorId}
    where ${parentPost.id} = ${outerPost("parent_id")}
      and ${parentPost.deletedAt} is null
      and not ${invisibleAuthorOf(viewerId, parentPost.authorId, parentAuthor)}
      and not ${privatePostHiddenOf(viewerId, parentPost, parentAuthor)}
    limit 1
  )`;
}

function parentPrivateFlag(viewerId: string | null) {
  // A scalar LIMIT 1 (not EXISTS) keeps the planner on post_pkey; the
  // correlated id is the primary key, so the answer is identical.
  return sql<boolean>`((
    select true from ${post} as parent_post
    inner join ${user} as parent_author on ${parentAuthor.id} = ${parentPost.authorId}
    where ${parentPost.id} = ${outerPost("parent_id")}
      and ${privatePostHiddenOf(viewerId, parentPost, parentAuthor)}
    limit 1
  ) is not null)`.mapWith(Boolean);
}

const quotedAttachmentOwner = {
  id: quotedPostTable.id,
  removedAt: quotedPostTable.removedAt,
  deletedAt: quotedPostTable.deletedAt,
};

/** The quoted post embedded in a quote, or null when its author is hidden. */
function quotedPreview(viewerId: string | null): SQL<QuotedPreview | null> {
  return sql<QuotedPreview | null>`(
    select jsonb_build_object(
      'id', ${quotedPostTable.id},
      'content', case
        when ${quotedPostTable.removedAt} is not null or ${quotedPostTable.deletedAt} is not null
        then null else ${quotedPostTable.content}
      end,
      'removed', (${quotedPostTable.removedAt} is not null),
      'deleted', (${quotedPostTable.deletedAt} is not null),
      'removedReason', case
        when ${quotedPostTable.removedAt} is not null and ${quotedPostTable.authorId} = ${viewerId}
        then ${quotedPostTable.removedReason}
        else null
      end,
      'attachments', ${postAttachmentsSelection(false, quotedAttachmentOwner)},
      'matchCard', ${postMatchCardSelection(quotedAttachmentOwner)},
      'steamGameCard', ${postSteamGameCardSelection(quotedAttachmentOwner)},
      'author', ${previewAuthor(quotedAuthor)}
    )
    from ${post} as quoted_post
    inner join ${user} as quoted_author on ${quotedAuthor.id} = ${quotedPostTable.authorId}
    where ${quotedPostTable.id} = ${outerPost("quoted_post_id")}
      and not ${invisibleAuthorOf(viewerId, quotedPostTable.authorId, quotedAuthor)}
      and not ${privatePostHiddenOf(viewerId, quotedPostTable, quotedAuthor)}
    limit 1
  )`;
}

function quotedPrivateFlag(viewerId: string | null) {
  return sql<boolean>`((
    select true from ${post} as quoted_post
    inner join ${user} as quoted_author on ${quotedAuthor.id} = ${quotedPostTable.authorId}
    where ${quotedPostTable.id} = ${outerPost("quoted_post_id")}
      and ${privatePostHiddenOf(viewerId, quotedPostTable, quotedAuthor)}
    limit 1
  ) is not null)`.mapWith(Boolean);
}

const likeCount = sql<number>`(
  select count(*) from ${postLike} where ${postLike.postId} = ${outerPost("id")}
)`;

const repostCount = sql<number>`(
  select count(*) from ${postRepost} where ${postRepost.postId} = ${outerPost("id")}
)`;

/**
 * Author-deleted replies are excluded so the count matches the reply feed. An
 * account tombstone (no author) is listed there, so it is counted.
 */
const replyCount = sql<number>`(
  select count(*) from ${post} as reply
  where reply.parent_id = ${outerPost("id")}
    and (reply.deleted_at is null or reply.author_id is null)
)`;

function viewerHasLiked(viewerId: string | null) {
  return sql<boolean>`exists (
    select 1 from ${postLike}
    where ${postLike.postId} = ${outerPost("id")} and ${postLike.userId} = ${viewerId}
  )`.mapWith(Boolean);
}

function viewerHasReposted(viewerId: string | null) {
  return sql<boolean>`exists (
    select 1 from ${postRepost}
    where ${postRepost.postId} = ${outerPost("id")} and ${postRepost.userId} = ${viewerId}
  )`.mapWith(Boolean);
}

function viewerHasBookmarked(viewerId: string | null) {
  return sql<boolean>`exists (
    select 1 from ${postBookmark}
    where ${postBookmark.postId} = ${outerPost("id")} and ${postBookmark.userId} = ${viewerId}
  )`.mapWith(Boolean);
}

/** The one projection every feed and thread reads posts through. */
export const postSelection = (viewerId: string | null) => ({
  id: post.id,
  content: sql<
    string | null
  >`case when ${post.removedAt} is not null or ${post.deletedAt} is not null then null else ${post.content} end`,
  removed: sql<boolean>`${post.removedAt} is not null`.mapWith(Boolean),
  deleted: sql<boolean>`${post.deletedAt} is not null`.mapWith(Boolean),
  removedReason: sql<
    string | null
  >`case when ${post.removedAt} is not null and ${post.authorId} = ${viewerId} then ${post.removedReason} else null end`,
  unavailable: sql<boolean>`false`.mapWith(Boolean),
  private: privatePostHidden(viewerId),
  createdAt: post.createdAt,
  editedAt: post.editedAt,
  parentId: post.parentId,
  parent: parentPreview(viewerId),
  parentPrivate: parentPrivateFlag(viewerId),
  quotedPostId: post.quotedPostId,
  quoted: quotedPreview(viewerId),
  quotedPrivate: quotedPrivateFlag(viewerId),
  attachments: postAttachments,
  matchCard: postMatchCardSelection(),
  steamGameCard: postSteamGameCardSelection(),
  // The thread queries left-join `user`: an account tombstone has no author,
  // and its card is the blank one `unavailable` posts already carry. Plain SQL
  // fields, not columns, so Drizzle never collapses the object to null.
  accountDeleted: sql<boolean>`${post.authorId} is null`.mapWith(Boolean),
  author: {
    id: sql<string>`coalesce(${user.id}, '')`,
    name: sql<string>`coalesce(${user.name}, '')`,
    username: sql<string | null>`${user.username}`,
    displayUsername: sql<string | null>`${user.displayUsername}`,
    image: sql<string | null>`${user.image}`,
  },
  likeCount,
  replyCount,
  repostCount,
  viewerHasLiked: viewerHasLiked(viewerId),
  viewerHasReposted: viewerHasReposted(viewerId),
  viewerHasBookmarked: viewerHasBookmarked(viewerId),
  repostedBy: sql<RepostAttribution | null>`null`,
});

export type RepostAttribution = {
  id: string;
  name: string | null;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
  repostedAt: Date;
};

type ReplyDescendant = ReplyBranchNode & { rootPostId: string };

/**
 * The bounded reply continuation.
 * A recursive term may not carry ORDER BY or LIMIT here, so each node's
 * oldest `THREAD_REPLY_BRANCH_CHILD_FANOUT` children are chosen by a LATERAL
 * subquery, a per-node index lookup spelled as a lateral join the recursive
 * term can contain. The
 * branch selector sorts the rows itself, so traversal order does not leak
 * into the answer.
 *
 * The outer LIMIT stops the recursive query once it has enough rows —
 * nothing sorts the recursive result — so `DESCENDANT_BUDGET` bounds work as
 * well as output. The fanout and depth caps bound
 * each path.
 */
async function replyContinuationPages(args: {
  db: PgDatabase;
  viewerId: string | null;
  /** The post on screen. While it is hidden from the viewer, no branch is shown. */
  focusedPostId: string;
  rootPostIds: readonly string[];
  limit: number;
  cursors?: ReadonlyMap<string, string>;
}) {
  if (args.rootPostIds.length === 0) return [];

  const rows = await runSql<{
    id: string;
    root_id: string;
    parent_id: string;
    author_id: string | null;
    created_at: string;
    focused_author_id: string | null;
  }>(
    args.db,
    sql`
    with recursive roots(root_id) as (
      select unnest(${sql.param([...args.rootPostIds])}::text[])
      where exists (select 1 from focused)
    ),
    focused as (
      select ${post.authorId} as author_id from ${post}
      left join ${user} on ${user.id} = ${post.authorId}
      where ${post.id} = ${args.focusedPostId}
        and not ${invisibleAuthor(args.viewerId)} and not ${privatePostHidden(args.viewerId)}
    ),
    descendants as (
      select child.*, roots.root_id, 1 as depth
      from roots
      cross join lateral (
        select id, parent_id, author_id, created_at from ${post}
        where parent_id = roots.root_id
        order by created_at asc, id asc
        limit ${THREAD_REPLY_BRANCH_CHILD_FANOUT}
      ) child
      union all
      select child.*, descendants.root_id, descendants.depth + 1
      from descendants
      cross join lateral (
        select id, parent_id, author_id, created_at from ${post}
        where parent_id = descendants.id
        order by created_at asc, id asc
        limit ${THREAD_REPLY_BRANCH_CHILD_FANOUT}
      ) child
      where descendants.depth < ${THREAD_REPLY_BRANCH_MAX_DEPTH}
    )
    select descendants.id, root_id, parent_id, descendants.author_id, created_at,
      focused.author_id as focused_author_id
    from descendants cross join focused
    limit ${THREAD_REPLY_BRANCH_DESCENDANT_BUDGET}
  `,
  );

  const [first] = rows;
  if (!first) return [];

  const descendantsByRoot = new Map<string, ReplyDescendant[]>();
  for (const row of rows) {
    const descendants = descendantsByRoot.get(row.root_id) ?? [];
    descendants.push({
      id: row.id,
      parentId: row.parent_id,
      authorId: row.author_id,
      createdAt: new Date(row.created_at),
      rootPostId: row.root_id,
    });
    descendantsByRoot.set(row.root_id, descendants);
  }

  const branchByRoot = new Map(
    args.rootPostIds.map((rootPostId) => [
      rootPostId,
      selectReplyBranch(
        rootPostId,
        first.focused_author_id,
        descendantsByRoot.get(rootPostId) ?? [],
      ),
    ]),
  );
  const selectedIds = [...branchByRoot.values()].flatMap((branch) => branch.map((row) => row.id));
  if (selectedIds.length === 0) return [];

  const visibleRows = await args.db
    .select(postSelection(args.viewerId))
    .from(post)
    .leftJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        textIn(post.id, selectedIds),
        not(invisibleAuthor(args.viewerId)),
        not(privatePostHidden(args.viewerId)),
      ),
    );
  const visibleById = new Map(visibleRows.map((row) => [row.id, row]));

  return args.rootPostIds.flatMap((rootPostId) => {
    const branch = branchByRoot.get(rootPostId) ?? [];
    if (branch.length === 0) return [];

    const rawCursor = args.cursors?.get(rootPostId);
    let start = 0;
    if (rawCursor) {
      const cursor = postCursor.decode(rawCursor);
      const cursorIndex = branch.findIndex((row) => row.id === cursor.id);
      const cursorPost = branch[cursorIndex];
      if (!cursorPost || cursorPost.createdAt.getTime() !== cursor.createdAt.getTime()) {
        throw new AppError("BAD_REQUEST", { message: "Malformed pagination cursor." });
      }
      start = cursorIndex + 1;
    }

    const visibleBranch = branch
      .slice(start)
      .map((row) => visibleById.get(row.id))
      .filter((row) => row !== undefined);
    const hasMore = visibleBranch.length > args.limit;
    const items = hasMore ? visibleBranch.slice(0, args.limit) : visibleBranch;
    const last = items.at(-1);

    return [
      {
        rootPostId,
        items,
        nextCursor: hasMore && last ? postCursor.encode(last.createdAt, last.id) : null,
      },
    ];
  });
}

const focusedPost = alias(post, "focused_post");
const focusedAuthor = alias(user, "focused_author");
const feedOriginal = alias(post, "feed_original");
const feedReposter = alias(user, "feed_reposter");
const feedOriginalAuthor = alias(user, "feed_original_author");
const feedReposterCard = sql`jsonb_build_object('id', ${feedReposter.id}, 'name', ${feedReposter.name},
  'username', ${feedReposter.username}, 'displayUsername', ${feedReposter.displayUsername},
  'image', ${feedReposter.image})`;
type ReposterCard = Omit<RepostAttribution, "repostedAt">;
type RankedReposter = { followed: boolean; card: ReposterCard };

type FeedEventRow = {
  event_at: Date;
  post_id: string;
  reposter_id: string | null;
  reposter: ReposterCard | null;
};

async function feedEventPage(
  db: PgDatabase,
  args: {
    viewerId: string | null;
    cursor: string | undefined;
    limit: number;
    authorId?: string;
    feed: "global" | "following";
    kind: "posts" | "replies" | "all" | "shares";
    includeReposts: boolean;
    q?: string;
    gameHashtagKey?: string;
    followedIds: string[] | null;
    taggedIds: string[] | null;
  },
) {
  const decoded = args.cursor ? postFeedCursor.decode(args.cursor) : undefined;
  const cursorAuthored = decoded
    ? sql`(${post.createdAt}, ${post.id}, ''::text) < (
        ${sql.param(decoded.createdAt, post.createdAt)},
        ${sql.param(decoded.first, post.id)},
        ${sql.param(decoded.second ?? "", postRepost.userId)}
      )`
    : undefined;
  const cursorRepost = decoded
    ? sql`(${postRepost.createdAt}, ${postRepost.postId}, ${postRepost.userId}) < (
        ${sql.param(decoded.createdAt, postRepost.createdAt)},
        ${sql.param(decoded.first, postRepost.postId)},
        ${sql.param(decoded.second ?? "", postRepost.userId)}
      )`
    : undefined;

  const authoredArmFilters = [
    isNull(post.deletedAt),
    args.q || args.gameHashtagKey ? isNull(post.removedAt) : undefined,
    args.q ? containsPostText(post.content, args.q) : undefined,
    args.gameHashtagKey ? containsHashtag(post.content, args.gameHashtagKey) : undefined,
    args.taggedIds ? textIn(post.id, args.taggedIds) : undefined,
    args.authorId ? eq(post.authorId, args.authorId) : undefined,
    args.kind === "shares" ? not(isNull(post.quotedPostId)) : undefined,
    args.kind === "posts"
      ? isNull(post.parentId)
      : args.kind === "replies"
        ? not(isNull(post.parentId))
        : undefined,
    args.feed === "following" ? inFollowing(args, post.authorId) : undefined,
    not(invisibleAuthor(args.viewerId)),
    not(privatePostHidden(args.viewerId)),
  ];

  const repostArmFilters = [
    not(invisibleAuthorOf(args.viewerId, feedReposter.id, feedReposter)),
    not(privateUserHiddenOf(args.viewerId, feedReposter)),
    args.q || args.gameHashtagKey ? isNull(feedOriginal.deletedAt) : undefined,
    args.q || args.gameHashtagKey ? isNull(feedOriginal.removedAt) : undefined,
    args.q || args.gameHashtagKey
      ? not(privatePostHiddenOf(args.viewerId, feedOriginal, feedOriginalAuthor))
      : undefined,
    args.q ? containsPostText(feedOriginal.content, args.q) : undefined,
    args.gameHashtagKey ? containsHashtag(feedOriginal.content, args.gameHashtagKey) : undefined,
    args.taggedIds ? textIn(postRepost.postId, args.taggedIds) : undefined,
    args.authorId ? eq(postRepost.userId, args.authorId) : undefined,
    args.kind === "posts" ? isNull(feedOriginal.parentId) : undefined,
    args.feed === "following" ? inFollowing(args, postRepost.userId) : undefined,
  ];

  const repostArm =
    args.kind === "replies" || (args.authorId && !args.includeReposts && args.kind !== "shares")
      ? undefined
      : sql`union all (
    select ${postRepost.createdAt} as event_at, ${postRepost.postId} as post_id,
      ${postRepost.userId} as reposter_id, ${postRepost.userId} as reposter_key
    from ${postRepost}
    inner join ${user} as feed_reposter on ${feedReposter.id} = ${postRepost.userId}
    inner join ${post} as feed_original on ${feedOriginal.id} = ${postRepost.postId}
    inner join ${user} as feed_original_author
      on ${feedOriginalAuthor.id} = ${feedOriginal.authorId}
    where ${and(...repostArmFilters)} ${cursorRepost ? sql`and ${cursorRepost}` : sql``}
    order by ${postRepost.createdAt} desc, ${postRepost.postId} desc, ${postRepost.userId} desc
    limit ${args.limit + 1})`;

  const events = (
    await runSql<FeedEventRow>(
      db,
      sql`
      with events as (
        (select ${post.createdAt} as event_at, ${post.id} as post_id,
          null::text as reposter_id, ''::text as reposter_key
        from ${post}
        inner join ${user} on ${user.id} = ${post.authorId}
        where ${and(...authoredArmFilters)} ${cursorAuthored ? sql`and ${cursorAuthored}` : sql``}
        order by ${post.createdAt} desc, ${post.id} desc, ''::text desc
        limit ${args.limit + 1})
        ${repostArm ? sql`${repostArm}` : sql``}
      )
      select event_at, post_id, reposter_id,
        (select ${feedReposterCard} from ${user} as feed_reposter
          where ${feedReposter.id} = events.reposter_id) as reposter
      from events
      order by event_at desc, post_id desc, reposter_key desc
      limit ${args.limit + 1}
    `,
    )
  ).map((row) => ({ ...row, event_at: new Date(row.event_at) }));

  const hasMore = events.length > args.limit;
  const page = hasMore ? events.slice(0, args.limit) : events;
  const last = page.at(-1);
  if (page.length === 0 || !last) return { items: [], nextCursor: null };

  const postRows = await db
    .select({
      ...postSelection(args.viewerId),
      originalUnavailable:
        sql<boolean>`${invisibleAuthor(args.viewerId)} or ${privatePostHidden(args.viewerId)}`.mapWith(
          Boolean,
        ),
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(textIn(post.id, [...new Set(page.map((event) => event.post_id))]));
  const rowById = new Map(postRows.map((row) => [row.id, row]));

  type FeedItem = Omit<(typeof postRows)[number], "originalUnavailable">;
  const items: FeedItem[] = [];

  for (const event of page) {
    const row = rowById.get(event.post_id);
    if (!row) continue;
    const { reposter } = event;

    const { originalUnavailable, ...visibleRow } = row;

    if (originalUnavailable) {
      if (!reposter) continue;
      items.push({
        ...visibleRow,
        content: null,
        removed: false,
        deleted: false,
        removedReason: null,
        unavailable: true,
        accountDeleted: false,
        parentId: null,
        parent: null,
        quotedPostId: null,
        quoted: null,
        attachments: [],
        matchCard: null,
        steamGameCard: null,
        author: { id: "", name: "", username: null, displayUsername: null, image: null },
        likeCount: 0,
        replyCount: 0,
        repostCount: 0,
        viewerHasLiked: false,
        viewerHasReposted: false,
        viewerHasBookmarked: false,
        repostedBy: { ...reposter, repostedAt: event.event_at },
      });
      continue;
    }

    items.push({
      ...visibleRow,
      repostedBy: reposter ? { ...reposter, repostedAt: event.event_at } : null,
    });
  }

  return {
    items,
    nextCursor:
      hasMore && last
        ? postFeedCursor.encode(last.event_at, last.post_id, last.reposter_id ?? undefined)
        : null,
  };
}

export interface RankingMetadata {
  snapshotId: string;
  expiresAt: string;
  hasInterests: boolean;
  suggestions: RankSuggestion[];
}

/**
 * Hydrates one ranked slice through the shared projection, then re-checks
 * liveness item by item: hidden, deleted, removed, filter-mismatched and
 * scope-ineligible rows drop, a withdrawn amplification downgrades in place.
 */
async function hydrateRankedSlice(args: {
  db: PgDatabase;
  viewerId: string;
  scope: RankScope;
  slice: readonly { postId: string; reposterId: string | null; eventAt: string }[];
  q: string | undefined;
  gameHashtagKey: string | null;
}) {
  if (args.slice.length === 0) return [];
  const postIds = [...new Set(args.slice.map((item) => item.postId))];
  const reposterByPost = Object.fromEntries(
    args.slice.flatMap((item) => (item.reposterId ? [[item.postId, item.reposterId]] : [])),
  );
  const selection = {
    ...postSelection(args.viewerId),
    authorId: sql<string>`${post.authorId}`,
    rawContent: post.content,
    removedAt: post.removedAt,
    deletedAt: post.deletedAt,
    followed: viewerIsFollowing(args.viewerId),
    // The entry's repost, when it still stands and this viewer may see who made it.
    reposter: sql<RankedReposter | null>`(
      select jsonb_build_object(
        'followed', ${viewerIsFollowing(args.viewerId, feedReposter.id)},
        'card', ${feedReposterCard}
      )
      from ${postRepost}
      join ${user} as feed_reposter on ${feedReposter.id} = ${postRepost.userId}
      where ${postRepost.postId} = ${post.id}
        and ${postRepost.userId} = ${JSON.stringify(reposterByPost)}::jsonb ->> ${post.id}
        and not ${invisibleAuthorOf(args.viewerId, feedReposter.id, feedReposter)}
        and not ${privateUserHiddenOf(args.viewerId, feedReposter)}
    )`,
  };
  const rows = await args.db
    .select(selection)
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        textIn(post.id, postIds),
        args.q ? containsPostText(post.content, args.q) : undefined,
        not(invisibleAuthor(args.viewerId)),
        not(privatePostHidden(args.viewerId)),
      ),
    );
  const rowById = new Map(rows.map((row) => [row.id, row]));

  // One item shape with a nullable `repostedBy`.
  const items: Array<
    Omit<
      (typeof rows)[number],
      "authorId" | "rawContent" | "removedAt" | "deletedAt" | "followed" | "reposter"
    >
  > = [];
  for (const entry of args.slice) {
    const row = rowById.get(entry.postId);
    if (!row) continue;
    const { authorId, rawContent, removedAt, deletedAt, followed, reposter, ...visibleRow } = row;
    if (deletedAt || removedAt) continue;
    if (
      args.gameHashtagKey &&
      !extractRankHashtagKeys([rawContent]).includes(args.gameHashtagKey)
    ) {
      continue;
    }

    const repost =
      args.scope !== "following" || reposter?.card.id === args.viewerId || reposter?.followed
        ? reposter
        : null;
    // Following lists a post for its author or for its live repost.
    if (args.scope === "following" && !repost && authorId !== args.viewerId && !followed) continue;
    if (args.scope === "discover" && authorId === args.viewerId) continue;
    items.push({
      ...visibleRow,
      repostedBy: repost ? { ...repost.card, repostedAt: new Date(entry.eventAt) } : null,
    });
  }
  return items;
}

export interface PostListInput {
  cursor?: string | undefined;
  limit?: number | undefined;
  authorId?: string | undefined;
  feed?: "global" | "following" | "bookmarks" | "discover" | undefined;
  ranked?: boolean | undefined;
  snapshotId?: string | undefined;
  parentId?: string | undefined;
  continuationRootId?: string | undefined;
  includeReplies?: boolean | undefined;
  includeReposts?: boolean | undefined;
  kind?: "posts" | "replies" | "all" | "shares" | undefined;
  q?: string | undefined;
  gameSlug?: string | undefined;
}

function pageTextsForMentions(page: {
  items: ReadonlyArray<{ content: string | null; quoted: QuotedPreview | null }>;
  continuations?: ReadonlyArray<{
    items: ReadonlyArray<{ content: string | null; quoted: QuotedPreview | null }>;
  }>;
}): Array<string | null> {
  const texts: Array<string | null> = [];
  for (const item of page.items) texts.push(item.content, item.quoted?.content ?? null);
  for (const continuation of page.continuations ?? []) {
    for (const item of continuation.items) texts.push(item.content, item.quoted?.content ?? null);
  }
  return texts;
}

export async function listBookmarkedPosts(
  db: PgDatabase,
  { viewerId, cursor, limit }: { viewerId: string; cursor: string | undefined; limit: number },
) {
  const selection = { ...postSelection(viewerId), bookmarkedAt: postBookmark.createdAt };
  const page = await keysetPage({
    codec: postCursor,
    cursor,
    limit,
    selection,
    createdAt: postBookmark.createdAt,
    createdAtField: "bookmarkedAt",
    id: post.id,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(post)
        .innerJoin(user, eq(user.id, post.authorId))
        .innerJoin(
          postBookmark,
          and(eq(postBookmark.postId, post.id), eq(postBookmark.userId, viewerId)),
        )
        .where(
          and(
            isNull(post.deletedAt),
            not(invisibleAuthor(viewerId)),
            not(privatePostHidden(viewerId)),
            cursorFilter,
          ),
        )
        .orderBy(desc(postBookmark.createdAt), desc(post.id))
        .limit(limit + 1),
  });
  return {
    ...page,
    gameMentions: await gameMentionsFor(db, pageTextsForMentions(page)),
    ranking: null,
  };
}

/** The shared chronological, reply and ranked list implementations. */
export async function listPosts(
  db: PgDatabase,
  // `now` is for tests. It is not part of PostListInput: a visitor must never set the clock.
  input: PostListInput & { viewerId: string | null; now?: Date | undefined },
) {
  const anonymous = input.viewerId === null;
  if (anonymous && !input.parentId && !input.continuationRootId) {
    throw new AppError("UNAUTHORIZED");
  }
  const viewerId = input.viewerId;
  const limit = Math.min(input.limit ?? POST_PAGE_SIZE, POST_PAGE_SIZE_MAX);

  // These filters answer an empty page, since Postgres cannot bind a NUL.
  if ([input.q, input.authorId, input.gameSlug].some((value) => value?.includes("\u0000"))) {
    return { items: [], nextCursor: null, gameMentions: {}, ranking: null };
  }

  if (input.ranked) {
    if (!viewerId) throw new AppError("UNAUTHORIZED");
    // SAFETY: only the two snapshot routes set `ranked`, and their contract
    // accepts the three ranked scopes alone.
    const scope = input.feed as RankScope;
    const q = input.q;
    const gameSlug = input.gameSlug;
    const now = input.now ?? new Date();

    let snapshot: LoadedRankSnapshot;
    let offset = 0;
    let after: RankContinuationPosition | undefined;
    if (input.cursor) {
      const decoded = postRankCursor.decode(input.cursor);
      if (input.snapshotId && input.snapshotId !== decoded.snapshotId) {
        throw new AppError("BAD_REQUEST", { message: RANK_SNAPSHOT_INVALID_MESSAGE });
      }
      snapshot = await loadRankSnapshot(db, {
        viewerId,
        snapshotId: decoded.snapshotId,
        scope,
        q,
        gameSlug,
        now,
      });
      offset = decoded.offset;
      after = decoded.after;
    } else if (input.snapshotId) {
      snapshot = await loadRankSnapshot(db, {
        viewerId,
        snapshotId: input.snapshotId,
        scope,
        q,
        gameSlug,
        now,
      });
    } else {
      const built = await buildRankSnapshot(db, { viewerId, scope, q, gameSlug, now });
      snapshot = { ...built, scope, q: q ?? null, gameSlug: gameSlug ?? null };
    }

    const items: Awaited<ReturnType<typeof hydrateRankedSlice>> = [];
    // One small read usually fills the page. When it doesn't, full batches keep
    // the number of reads low.
    let batch = Math.min(limit + RANKED_PAGE_MARGIN, POST_PAGE_SIZE_MAX);
    while (items.length < limit && offset < snapshot.items.length) {
      const slice = snapshot.items.slice(offset, offset + batch);
      batch = POST_PAGE_SIZE_MAX;
      const hydrated = await hydrateRankedSlice({
        db,
        viewerId,
        scope,
        slice,
        q,
        gameHashtagKey: snapshot.gameHashtagKey,
      });
      const selected = hydrated.slice(0, limit - items.length);
      items.push(...selected);
      const last = selected.at(-1);
      offset +=
        items.length === limit && last
          ? slice.findIndex((entry) => entry.postId === last.id) + 1
          : slice.length;
    }
    let hasMore = offset < snapshot.items.length;
    if (!hasMore) {
      let scanAfter = after;
      while (items.length <= limit) {
        const slice = await rankContinuation(db, {
          viewerId,
          snapshot,
          after: scanAfter,
          limit: POST_PAGE_SIZE_MAX,
        });
        if (slice.length === 0) break;
        const hydrated = await hydrateRankedSlice({
          db,
          viewerId,
          scope,
          slice,
          q,
          gameHashtagKey: snapshot.gameHashtagKey,
        });
        const selected = hydrated.slice(0, limit + 1 - items.length);
        const room = limit - items.length;
        items.push(...selected.slice(0, room));
        if (selected.length > room) {
          hasMore = true;
          const last = items.at(-1);
          const entry = slice.find((candidate) => candidate.postId === last?.id);
          if (entry) after = { eventAt: entry.eventAt, postId: entry.postId };
          break;
        }
        const lastScanned = slice.at(-1);
        if (!lastScanned) break;
        scanAfter = { eventAt: lastScanned.eventAt, postId: lastScanned.postId };
        after = scanAfter;
        if (slice.length < POST_PAGE_SIZE_MAX) break;
      }
    }
    const rankedPage = {
      items,
      nextCursor: hasMore ? postRankCursor.encode(snapshot.id, offset, after) : null,
    };
    const gameMentions = await gameMentionsFor(db, pageTextsForMentions(rankedPage));
    const suggestions =
      scope !== "following" && !input.cursor
        ? await suggestRankAuthors(db, viewerId, snapshot.items, {
            q,
            gameHashtagKey: snapshot.gameHashtagKey,
          })
        : [];
    return {
      ...rankedPage,
      gameMentions,
      ranking: {
        snapshotId: snapshot.id,
        expiresAt: snapshot.expiresAt.toISOString(),
        hasInterests: snapshot.hasInterests,
        suggestions,
      } satisfies RankingMetadata,
    };
  }

  if (input.continuationRootId) {
    const [rootReply] = await db
      .select({
        parentId: post.parentId,
        // The test `focused` makes in `replyContinuationPages`. An account tombstone has no author
        // to hide. Only a private post without an author would make this NULL, and the check
        // `post_account_tombstone` refuses one: `is true` would hide it here, as `focused` does.
        parentVisible: sql<boolean>`(
          (${focusedPost.authorId} is null
            or not ${invisibleAuthorOf(viewerId, focusedPost.authorId, focusedAuthor)})
          and not ${privatePostHiddenOf(viewerId, focusedPost, focusedAuthor)}
        ) is true`.mapWith(Boolean),
      })
      .from(post)
      .leftJoin(user, eq(user.id, post.authorId))
      .leftJoin(focusedPost, eq(focusedPost.id, post.parentId))
      .leftJoin(focusedAuthor, eq(focusedAuthor.id, focusedPost.authorId))
      .where(
        and(
          eq(post.id, input.continuationRootId),
          not(invisibleAuthor(viewerId)),
          not(privatePostHidden(viewerId)),
        ),
      )
      .limit(1);
    if (!rootReply?.parentId) {
      throw new AppError("NOT_FOUND", { message: "Reply not found." });
    }

    if (!rootReply.parentVisible) {
      throw new AppError("NOT_FOUND", { message: "Post not found." });
    }

    const [continuation] = await replyContinuationPages({
      db,
      viewerId,
      focusedPostId: rootReply.parentId,
      rootPostIds: [input.continuationRootId],
      limit,
      cursors: input.cursor ? new Map([[input.continuationRootId, input.cursor]]) : undefined,
    });

    return continuation
      ? {
          items: continuation.items,
          nextCursor: continuation.nextCursor,
          gameMentions: await gameMentionsFor(db, pageTextsForMentions(continuation)),
          ranking: null,
        }
      : { items: [], nextCursor: null, gameMentions: {}, ranking: null };
  }

  if (input.feed === "bookmarks") {
    if (!viewerId) throw new AppError("UNAUTHORIZED");
    return listBookmarkedPosts(db, { viewerId, cursor: input.cursor, limit });
  }

  const kind = input.kind ?? (input.includeReplies ? "all" : "posts");

  if (!input.parentId) {
    const tag = input.gameSlug ? await findGameTag(db, input.gameSlug) : undefined;
    if (input.gameSlug && !tag) {
      return { items: [], nextCursor: null, gameMentions: {}, ranking: null };
    }
    const page = await feedEventPage(db, {
      viewerId,
      cursor: input.cursor,
      limit,
      authorId: input.authorId,
      // SAFETY: ranked returned above, `bookmarks` returned above, and the
      // chronological feed route does not accept `discover`; only the two
      // home feeds reach this call.
      feed: input.feed as "global" | "following",
      kind,
      includeReposts: input.includeReposts ?? false,
      q: input.q,
      gameHashtagKey: tag?.gameHashtagKey,
      taggedIds: tag?.taggedIds ?? null,
      followedIds: input.feed === "following" ? await readFollowedIds(db, viewerId) : null,
    });
    return {
      ...page,
      gameMentions: await gameMentionsFor(db, pageTextsForMentions(page)),
      ranking: null,
    };
  }

  const filters = [
    // An account tombstone (no author) stays listed so the replies beneath it
    // remain reachable; an author's own delete still hides its whole branch.
    or(isNull(post.deletedAt), isNull(post.authorId)),
    eq(post.parentId, input.parentId),
    input.authorId ? eq(post.authorId, input.authorId) : undefined,
    not(invisibleAuthor(viewerId)),
    not(privatePostHidden(viewerId)),
  ];

  const selection = postSelection(viewerId);
  const page = await keysetPage({
    codec: postCursor,
    cursor: input.cursor,
    limit,
    selection,
    createdAt: post.createdAt,
    createdAtField: "createdAt",
    id: post.id,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(post)
        .leftJoin(user, eq(user.id, post.authorId))
        .where(and(...filters, cursorFilter))
        .orderBy(desc(post.createdAt), desc(post.id))
        .limit(limit + 1),
  });

  if (page.items.length === 0) return { ...page, gameMentions: {}, ranking: null };

  const continuations = await replyContinuationPages({
    db,
    viewerId,
    focusedPostId: input.parentId,
    rootPostIds: page.items.map((item) => item.id),
    limit: THREAD_REPLY_BRANCH_INITIAL_SIZE,
  });

  const response = { ...page, continuations };
  return {
    ...response,
    gameMentions: await gameMentionsFor(db, pageTextsForMentions(response)),
    ranking: null,
  };
}

type ThreadRow = SelectResultFields<ReturnType<typeof postSelection>>;

/**
 * One post plus the conversation above it, in one statement: a recursive CTE
 * walks up from the post and joins the ordinary projection. Hidden ancestors
 * leave a gap rather than 404ing the thread.
 */
export async function getThread(db: PgDatabase, args: { postId: string; viewerId: string | null }) {
  const viewerId = args.viewerId;

  const selection = postSelection(viewerId);
  const projection = sql.join(
    Object.entries(selection).map(([key, value]) =>
      key === "author"
        ? sql`jsonb_build_object(
            'id', coalesce(${user.id}, ''), 'name', coalesce(${user.name}, ''), 'username', ${user.username},
            'displayUsername', ${user.displayUsername}, 'image', ${user.image}
          ) as ${sql.identifier("author")}`
        : sql`${value} as ${sql.identifier(key)}`,
    ),
    sql`, `,
  );
  const rows = await runSql<ThreadRow & { depth: number }>(
    db,
    sql`
      with recursive chain as (
        select ${post.id} as id, ${post.parentId} as parent_id, 0 as depth
        from ${post}
        where ${post.id} = ${args.postId}
        union all
        select ancestor.id, ancestor.parent_id, chain.depth + 1
        from ${post} as ancestor
        join chain on ancestor.id = chain.parent_id
        where chain.depth < ${THREAD_ANCESTOR_MAX}
      )
      select ${projection}, chain.depth
      from chain
      join ${post} on ${post.id} = chain.id
      left join ${user} on ${user.id} = ${post.authorId}
      where not ${invisibleAuthor(viewerId)}
        and not ${privatePostHidden(viewerId)}
      order by chain.depth desc
    `,
  );

  // `depth` orders the rows and tells the focused post (0) from its ancestors. It is not sent.
  // The raw execution path hands timestamps back as text, so restore the Date
  // shape the projection declares (jsonb and int8 are already parsed).
  const thread = rows.map(({ depth, ...row }) => ({
    depth,
    row: {
      ...row,
      createdAt: new Date(row.createdAt),
      editedAt: row.editedAt === null ? null : new Date(row.editedAt),
    },
  }));
  // The focused post is the last row, unless this viewer may not see it.
  const last = thread.pop();
  if (last?.depth !== 0) {
    throw new AppError("NOT_FOUND", { message: "Post not found." });
  }
  const focused = last.row;
  const ancestors = thread.map(({ row }) => row);
  const texts = [focused, ...ancestors].flatMap((row) => [
    row.content,
    row.quoted?.content ?? null,
  ]);

  return {
    post: focused,
    ancestors,
    truncated: ancestors[0]?.parentId != null,
    gameMentions: await gameMentionsFor(db, texts),
  };
}
