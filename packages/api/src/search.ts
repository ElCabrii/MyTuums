import { and, desc, eq, isNull, not, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { game, post, user } from "@my-tuums/db/schema";
import { containsNullCharacter } from "@my-tuums/auth/rules";
import { z } from "zod";
import { SEARCH_PAGE_SIZE, SEARCH_PAGE_SIZE_MAX, SEARCH_QUERY_MAX_LENGTH } from "./constants.js";
import { createCursorCodec } from "./cursor.js";
import { keysetPage } from "./pagination.js";
import {
  containsIndexed,
  containsPostText,
  foldHandleQuery,
  foldText,
  matchesUsernamePrefix,
} from "./search-text.js";
import { gameMentionsFor, matchesGameQuery } from "./games.js";
import { postSelection } from "./posts.js";
import { publicUserColumns, viewerHasRequested, viewerIsFollowing } from "./users.js";
import { invisibleAuthor, privatePostHidden, visibleUser } from "./visibility.js";

/**
 * The user half of search. Both the handle prefix
 * (a btree range) and the folded substring match run in SQL; the query is
 * folded by the same SQL function as the column, never in JavaScript.
 * Posts search belongs to the posts part.
 */

const searchUserCursor = createCursorCodec(z.string().min(1));

/** The post search ties on `post.id`, which is a uuid. */
const searchPostCursor = createCursorCodec(z.uuid());

const searchUserSelection = (viewerId: string) => ({
  ...publicUserColumns,
  viewerIsFollowing: viewerIsFollowing(viewerId),
  hasRequested: viewerHasRequested(viewerId),
});

/**
 * The one definition of "this account is the one you typed"; three arms, each with an index, or
 * Postgres would read every account. A handle is ASCII and a trigger lowercases it, so only the
 * query is folded. Every caller refuses a NUL first: the prefix arm binds the query as it is.
 */
export function matchesUserQuery(q: string) {
  return sql<boolean>`(
    (${matchesUsernamePrefix(user.username, q)})
    or ${containsIndexed(user.username, q)}
    or ${containsIndexed(foldText(user.name), q)}
  )`;
}

/** Exact handle first, other handle prefixes second, substring-only matches last. */
export function userQueryRank(q: string) {
  return sql<number>`case
    when ${user.username} = ${foldHandleQuery(q)} then 0
    when ${matchesUsernamePrefix(user.username, q)} then 1
    else 2
  end`;
}

type SuggestedGame = Pick<
  typeof game.$inferSelect,
  "slug" | "hashtagKey" | "name" | "coverMediaPath" | "firstReleaseYear"
>;

/** The header dropdown's users and games; `posts` stays an empty compatibility field. */
export async function searchTypeahead(
  db: Pick<PgDatabase, "select">,
  args: { q: string; viewerId: string },
) {
  if (containsNullCharacter(args.q)) return { users: [], games: [], posts: [] };

  const games = sql<SuggestedGame[]>`(
    select coalesce(json_agg(g.card), '[]') from (
      select json_build_object('slug', ${game.slug}, 'hashtagKey', ${game.hashtagKey},
        'name', ${game.name}, 'coverMediaPath', ${game.coverMediaPath},
        'firstReleaseYear', ${game.firstReleaseYear}) as card
      from ${game} where ${matchesGameQuery(args.q)}
      order by coalesce(${game.popularityRank}, 2147483647), ${game.igdbId} limit 3
    ) g
  )`;
  // Joined to one constant row, so the games arrive even when no user matches.
  const rows = await db
    .select({ user: searchUserSelection(args.viewerId), games })
    .from(sql`(select 1) one`)
    .leftJoin(user, and(visibleUser(args.viewerId), matchesUserQuery(args.q)))
    .orderBy(userQueryRank(args.q), desc(user.createdAt), desc(user.id))
    .limit(5);

  return { users: rows.flatMap((row) => row.user ?? []), games: rows[0]?.games ?? [], posts: [] };
}

/** The results page's users, newest first, keyset-paginated like every list. */
export async function searchUsers(
  db: Pick<PgDatabase, "select">,
  args: { q: string; viewerId: string; cursor?: string | undefined; limit?: number | undefined },
) {
  if (containsNullCharacter(args.q)) return { items: [], nextCursor: null };
  if (args.q.length > SEARCH_QUERY_MAX_LENGTH) return { items: [], nextCursor: null };

  const limit = Math.min(args.limit ?? SEARCH_PAGE_SIZE, SEARCH_PAGE_SIZE_MAX);
  const filters = [matchesUserQuery(args.q), visibleUser(args.viewerId)];
  const selection = searchUserSelection(args.viewerId);

  return keysetPage({
    codec: searchUserCursor,
    cursor: args.cursor,
    limit,
    selection,
    createdAt: user.createdAt,
    createdAtField: "createdAt",
    id: user.id,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(user)
        .where(and(...filters, cursorFilter))
        .orderBy(desc(user.createdAt), desc(user.id))
        .limit(limit + 1),
  });
}

/**
 * Post search: top-level posts matching the folded
 * query, newest first, keyset-paginated. Neither tombstone is a result — the
 * WHERE clause matches the raw text, so removal and deletion must exclude the
 * row, not merely null its projection. Replies are excluded, like the global
 * feed, and the same visibility filter applies.
 */
export async function searchPosts(
  db: PgDatabase,
  args: {
    q: string;
    viewerId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
) {
  if (containsNullCharacter(args.q) || args.q.length > SEARCH_QUERY_MAX_LENGTH) {
    return { items: [], nextCursor: null, gameMentions: {} };
  }

  const limit = Math.min(args.limit ?? SEARCH_PAGE_SIZE, SEARCH_PAGE_SIZE_MAX);
  const filters = [
    containsPostText(post.content, args.q),
    isNull(post.parentId),
    isNull(post.removedAt),
    isNull(post.deletedAt),
    not(invisibleAuthor(args.viewerId)),
    not(privatePostHidden(args.viewerId)),
  ];

  const selection = postSelection(args.viewerId);
  const page = await keysetPage({
    codec: searchPostCursor,
    cursor: args.cursor,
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
        .innerJoin(user, eq(user.id, post.authorId))
        .where(and(...filters, cursorFilter))
        .orderBy(desc(post.createdAt), desc(post.id))
        .limit(limit + 1),
  });

  const texts = page.items.flatMap((item) => [item.content, item.quoted?.content ?? null]);
  return { ...page, gameMentions: await gameMentionsFor(db, texts) };
}
