import { and, asc, desc, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { game, user } from "@my-tuums/db/pg/schema";
import { containsNullCharacter } from "@my-tuums/auth/rules";
import { z } from "zod";
import { SEARCH_PAGE_SIZE, SEARCH_PAGE_SIZE_MAX, SEARCH_QUERY_MAX_LENGTH } from "../constants.js";
import { createCursorCodec } from "../cursor.js";
import { keysetPage } from "./pagination.js";
import { containsText, foldHandleQuery, matchesUsernamePrefix } from "./search-text.js";
import { matchesGameQuery } from "./games.js";
import { publicUserColumns, viewerHasRequested, viewerIsFollowing } from "./users.js";
import { visibleUser } from "./visibility.js";

/**
 * The Postgres port of the user half of `../search.ts`. Both the handle prefix
 * (a btree range) and the folded substring match run in SQL; the query is
 * folded by the same immutable function as the column, never in JavaScript.
 * Posts search belongs to the posts part.
 */

const searchUserCursor = createCursorCodec(z.string().min(1));

const searchUserSelection = (viewerId: string) => ({
  ...publicUserColumns,
  viewerIsFollowing: viewerIsFollowing(viewerId),
  hasRequested: viewerHasRequested(viewerId),
});

/** The one definition of "this account is the one you typed", same three arms as D1. */
export function matchesUserQuery(q: string) {
  return sql<boolean>`(
    (${matchesUsernamePrefix(user.username, q)})
    or ${containsText(user.name, q)}
    or ${containsText(user.displayUsername, q)}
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

/** The header dropdown's users and games; `posts` stays an empty compatibility field. */
export async function searchTypeahead(
  db: Pick<PgDatabase, "select">,
  args: { q: string; viewerId: string },
) {
  if (containsNullCharacter(args.q)) return { users: [], games: [], posts: [] };

  const users = await db
    .select(searchUserSelection(args.viewerId))
    .from(user)
    .where(and(visibleUser(args.viewerId), matchesUserQuery(args.q)))
    .orderBy(userQueryRank(args.q), desc(user.createdAt), desc(user.id))
    .limit(5);

  const games = await db
    .select({
      slug: game.slug,
      hashtagKey: game.hashtagKey,
      name: game.name,
      coverMediaPath: game.coverMediaPath,
      firstReleaseYear: game.firstReleaseYear,
    })
    .from(game)
    .where(matchesGameQuery(args.q))
    .orderBy(sql`coalesce(${game.popularityRank}, 2147483647) asc`, asc(game.igdbId))
    .limit(3);

  return { users, games, posts: [] };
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
