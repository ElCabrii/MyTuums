import { and, asc, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { PgDatabase } from "@my-tuums/db/pg";
import { follow, game, gameFavorite, user, userBlock } from "@my-tuums/db/pg/schema";
import {
  containsNullCharacter,
  normalizeUsername,
  type LocalePreference,
} from "@my-tuums/auth/rules";
import { z } from "zod";
import { GAME_FAVORITES_PAGE_SIZE, SEARCH_QUERY_MAX_LENGTH } from "../constants.js";
import { createGameCursorCodec, createCursorCodec, type GameSort } from "../cursor.js";
import { containsText } from "./search-text.js";
import { textIn } from "./sql.js";
import { localizedGameSummary } from "./game-translations.js";

/**
 * The Postgres port of `../games.ts`: the same reads and the same favourite
 * pair over the pg tables. Nothing here is wired to an oRPC procedure yet;
 * plan 002's switch-over step will do that, and the equivalence suite
 * (`games.equivalence.test.ts`) runs both implementations against one fixture.
 */

const favoriteCursor = createCursorCodec(
  z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .refine((value) => Number(value) <= 2147483647),
);

type GameReader = Pick<PgDatabase, "select">;
type GameWriter = Pick<PgDatabase, "execute" | "select">;

/** The D1 predicate's pg shape: a ban in force, or a block in either direction. */
function visibleUserPg(viewerId: string | null) {
  return sql<boolean>`(
    coalesce(${user.banned}, false) = false
    and (${user.banExpires} is null or ${user.banExpires} > now())
    and not exists (
      select 1 from ${userBlock}
      where (${userBlock.blockerId} = ${user.id} and ${userBlock.blockedId} = ${viewerId})
         or (${userBlock.blockerId} = ${viewerId} and ${userBlock.blockedId} = ${user.id})
    )
  )`;
}

function viewerHasFavoritedGame(viewerId: string | null) {
  return sql<boolean>`exists (
    select 1 from ${gameFavorite}
    where ${gameFavorite.gameId} = ${game.igdbId} and ${gameFavorite.userId} = ${viewerId}
  )`;
}

/** The game page's whole read: the catalog row plus the favourite state. */
export function gamePageSelection(viewerId: string | null, locale: LocalePreference) {
  return {
    slug: game.slug,
    name: game.name,
    summary: localizedGameSummary(locale),
    coverMediaPath: game.coverMediaPath,
    firstReleaseYear: game.firstReleaseYear,
    firstReleaseDate: game.firstReleaseDate,
    hypeCount: game.hypeCount,
    genres: game.genres,
    platforms: game.platforms,
    favoriteCount: game.favoriteCount,
    viewerHasFavoritedGame: viewerHasFavoritedGame(viewerId),
  };
}

const gameCardSelection = {
  igdbId: game.igdbId,
  slug: game.slug,
  name: game.name,
  coverMediaPath: game.coverMediaPath,
  firstReleaseYear: game.firstReleaseYear,
  firstReleaseDate: game.firstReleaseDate,
  hypeCount: game.hypeCount,
  popularityRank: game.popularityRank,
  favoriteCount: game.favoriteCount,
};

const gameCursor = createGameCursorCodec();

interface GameSortEntry {
  orderBy: SQL[];
  cursorFilter: (cursor: { key: number | string | null; igdbId: number }) => SQL;
  keyOf: (row: {
    popularityRank: number | null;
    name: string;
    firstReleaseYear: number | null;
    favoriteCount: number;
    hypeCount: number;
  }) => number | string | null;
  baseFilter?: SQL | undefined;
}

/** TBA or a first release strictly in the future, compared on the database clock. */
function unreleasedFilter(): SQL {
  return sql`(${game.firstReleaseDate} is null or ${game.firstReleaseDate} > floor(extract(epoch from clock_timestamp())))`;
}

const GAME_SORTS = {
  popularity: {
    orderBy: [sql`coalesce(${game.popularityRank}, 2147483647) asc`, asc(game.igdbId)],
    cursorFilter: ({ key, igdbId }: { key: number | string | null; igdbId: number }) =>
      sql`(coalesce(${game.popularityRank}, 2147483647), ${game.igdbId}) > (${coalesceRankParam(key)}, ${igdbId})`,
    keyOf: (row: { popularityRank: number | null }) => row.popularityRank,
  },
  name: {
    orderBy: [asc(game.name), asc(game.igdbId)],
    cursorFilter: ({ key, igdbId }: { key: number | string | null; igdbId: number }) =>
      sql`(${game.name}, ${game.igdbId}) > (${key}, ${igdbId})`,
    keyOf: (row: { name: string }) => row.name,
  },
  year: {
    orderBy: [sql`coalesce(${game.firstReleaseYear}, 0) desc`, desc(game.igdbId)],
    cursorFilter: ({ key, igdbId }: { key: number | string | null; igdbId: number }) =>
      sql`(coalesce(${game.firstReleaseYear}, 0), ${game.igdbId}) < (${coalesceYearParam(key)}, ${igdbId})`,
    keyOf: (row: { firstReleaseYear: number | null }) => row.firstReleaseYear,
  },
  favorites: {
    orderBy: [desc(game.favoriteCount), desc(game.igdbId)],
    cursorFilter: ({ key, igdbId }: { key: number | string | null; igdbId: number }) =>
      sql`(${game.favoriteCount}, ${game.igdbId}) < (${sql.param(key, game.favoriteCount)}, ${igdbId})`,
    keyOf: (row: { favoriteCount: number }) => row.favoriteCount,
  },
  upcoming: {
    orderBy: [desc(game.hypeCount), desc(game.igdbId)],
    cursorFilter: ({ key, igdbId }: { key: number | string | null; igdbId: number }) =>
      sql`(${game.hypeCount}, ${game.igdbId}) < (${sql.param(key, game.hypeCount)}, ${igdbId})`,
    keyOf: (row: { hypeCount: number }) => row.hypeCount,
    baseFilter: unreleasedFilter(),
  },
} satisfies Record<GameSort, GameSortEntry>;

function coalesceRankParam(key: number | string | null): SQL {
  return sql`coalesce(${sql.param(key, game.popularityRank)}, 2147483647)`;
}

function coalesceYearParam(key: number | string | null): SQL {
  return sql`coalesce(${sql.param(key, game.firstReleaseYear)}, 0)`;
}

/** The same predicate as the D1 `matchesGameQuery`, over the pg fold. */
export function matchesGameQuery(q: string): SQL | undefined {
  return or(containsText(game.name, q), containsText(game.hashtagKey, q));
}

export type GameCardRow = {
  igdbId: number;
  slug: string;
  name: string;
  coverMediaPath: string | null;
  firstReleaseYear: number | null;
  firstReleaseDate: number | null;
  hypeCount: number;
  popularityRank: number | null;
  favoriteCount: number;
};

const HASHTAG_TOKEN = /#([a-zA-Z0-9_]{1,99})/g;

export function extractHashtagKeys(
  texts: Iterable<string | null | undefined>,
  maxKeys = 200,
): string[] {
  const keys = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(HASHTAG_TOKEN)) {
      keys.add(match[1].toLowerCase());
      if (keys.size >= maxKeys) return [...keys];
    }
  }
  return [...keys];
}

export async function gameMentionsFor(
  db: GameReader,
  texts: Iterable<string | null | undefined>,
): Promise<Record<string, string>> {
  const keys = extractHashtagKeys(texts);
  if (keys.length === 0) return {};
  const rows = await db
    .select({ hashtagKey: game.hashtagKey, slug: game.slug })
    .from(game)
    .where(textIn(game.hashtagKey, keys));
  return Object.fromEntries(rows.map((row) => [row.hashtagKey, row.slug]));
}

export async function gameKeysetPage(args: {
  db: GameReader;
  sort: GameSort;
  cursor: string | undefined;
  limit: number;
  filters?: SQL | undefined;
}): Promise<{ items: GameCardRow[]; nextCursor: string | null }> {
  const entry = GAME_SORTS[args.sort];
  const decoded = args.cursor ? gameCursor.decode(args.cursor, args.sort) : undefined;
  const baseFilter = "baseFilter" in entry ? entry.baseFilter : undefined;
  const where = and(baseFilter, decoded ? entry.cursorFilter(decoded) : undefined, args.filters);

  const rows: GameCardRow[] = await args.db
    .select(gameCardSelection)
    .from(game)
    .where(where)
    .orderBy(...entry.orderBy)
    .limit(args.limit + 1);

  const hasMore = rows.length > args.limit;
  const items = hasMore ? rows.slice(0, args.limit) : rows;
  const last = items.at(-1);
  if (!hasMore || !last) return { items, nextCursor: null };
  return { items, nextCursor: gameCursor.encode(args.sort, entry.keyOf(last), last.igdbId) };
}

export async function getGameBySlug(
  db: GameReader,
  args: { slug: string; locale: LocalePreference; viewerId: string | null },
) {
  // Postgres refuses a NUL in any text value (22021). A visitor typed it; the
  // answer is the same as for an unknown slug, never a 500.
  if (containsNullCharacter(args.slug)) return null;

  const [row] = await db
    .select(gamePageSelection(args.viewerId, args.locale))
    .from(game)
    .where(eq(game.slug, args.slug))
    .limit(1);
  return row ?? null;
}

export async function listGames(
  db: GameReader,
  args: {
    sort: GameSort;
    q?: string;
    cursor?: string;
    limit: number;
  },
): Promise<{ items: GameCardRow[]; nextCursor: string | null }> {
  if (args.q && (containsNullCharacter(args.q) || args.q.length > SEARCH_QUERY_MAX_LENGTH)) {
    return { items: [], nextCursor: null };
  }
  return gameKeysetPage({
    db,
    sort: args.sort,
    cursor: args.cursor,
    limit: args.limit,
    filters: args.q ? matchesGameQuery(args.q) : undefined,
  });
}

/**
 * Favourite/unfavourite, the same composite-PK idempotent pair as D1. The
 * count is moved by the pg trigger in the same transaction; a repeated action
 * affects no row and therefore moves nothing.
 */
export async function setGameFavorite(
  db: GameWriter,
  slug: string,
  userId: string,
  favorited: boolean,
) {
  if (containsNullCharacter(slug)) {
    throw new ORPCError("NOT_FOUND", { message: "No such game." });
  }

  // Two trips, deliberately. The count is maintained by a trigger that runs
  // after the mutation statement, and a CTE's SELECT cannot see a trigger's
  // update. Returning the pre-trigger count would make the second click of a
  // double-click report the old number. The mutation is one statement; the
  // read is the second and sees the committed trigger result.
  if (favorited) {
    await db.execute(sql`
      insert into game_favorite (game_id, user_id)
      select igdb_id, ${userId} from game where slug = ${slug}
      on conflict (game_id, user_id) do nothing`);
  } else {
    await db.execute(sql`
      delete from game_favorite
      where user_id = ${userId}
        and game_id = (select igdb_id from game where slug = ${slug})`);
  }

  const [row] = await db
    .select({ favoriteCount: game.favoriteCount })
    .from(game)
    .where(eq(game.slug, slug))
    .limit(1);
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such game." });
  return { slug, favoriteCount: row.favoriteCount, viewerHasFavoritedGame: favorited };
}

export async function listGameFavorites(
  db: GameReader,
  args: { username: string; cursor?: string; viewerId: string },
) {
  const [owner] = await db
    .select({ id: user.id, isPrivate: user.isPrivate })
    .from(user)
    .where(and(eq(user.username, normalizeUsername(args.username)), visibleUserPg(args.viewerId)))
    .limit(1);
  if (!owner) throw new ORPCError("NOT_FOUND", { message: "No such user." });

  if (owner.isPrivate && owner.id !== args.viewerId) {
    const [edge] = await db
      .select({ followerId: follow.followerId })
      .from(follow)
      .where(and(eq(follow.followerId, args.viewerId), eq(follow.followingId, owner.id)))
      .limit(1);
    if (!edge) return { items: [], nextCursor: null };
  }

  const cursor = args.cursor ? favoriteCursor.decode(args.cursor) : undefined;
  const rows = await db
    .select({
      createdAt: gameFavorite.createdAt,
      gameId: gameFavorite.gameId,
      slug: game.slug,
      name: game.name,
      coverMediaPath: game.coverMediaPath,
      firstReleaseYear: game.firstReleaseYear,
    })
    .from(gameFavorite)
    .innerJoin(game, eq(game.igdbId, gameFavorite.gameId))
    .where(
      and(
        eq(gameFavorite.userId, owner.id),
        cursor
          ? sql`(${gameFavorite.createdAt}, ${gameFavorite.gameId}) < (${sql.param(cursor.createdAt, gameFavorite.createdAt)}, ${Number(cursor.id)})`
          : undefined,
      ),
    )
    .orderBy(desc(gameFavorite.createdAt), desc(gameFavorite.gameId))
    .limit(GAME_FAVORITES_PAGE_SIZE + 1);

  const page = rows.slice(0, GAME_FAVORITES_PAGE_SIZE);
  const last = page.at(-1);
  return {
    items: page.map(({ slug, name, coverMediaPath, firstReleaseYear }) => ({
      slug,
      name,
      coverMediaPath,
      firstReleaseYear,
    })),
    nextCursor:
      rows.length > GAME_FAVORITES_PAGE_SIZE && last
        ? favoriteCursor.encode(last.createdAt, String(last.gameId))
        : null,
  };
}
