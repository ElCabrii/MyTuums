import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * The Postgres half of `../search-text.ts`. Both the column and the bound
 * query go through the same immutable SQL fold, so a character whose query
 * fold and column fold would disagree cannot lose itself. Folding the query
 * in JavaScript against the D1 dictionary was exactly that bug: `Ί`, `ΐ` and
 * `ϊ` fold to a form the SQL fold does not produce.
 */
/** Handles remain ASCII; fold the query without wrapping the indexed column. */
export const foldHandleQuery = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

export function matchesUsernamePrefix(column: SQLWrapper, query: string) {
  const prefix = foldHandleQuery(query);
  return sql`${column} >= ${prefix} and ${column} < ${`${prefix}\uffff`}`;
}

export function containsText(column: SQLWrapper, query: string) {
  // Postgres cannot bind NUL at all (22021). A query containing one matches
  // nothing, exactly like the D1 folder's answer.
  if (query.includes("\u0000")) return sql`false`;
  return sql`position(public.mytuums_search_fold(${query}) in public.mytuums_search_fold(${column})) > 0`;
}
