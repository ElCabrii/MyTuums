import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * The Postgres half of `../search-text.ts`. Both the column and the bound
 * query go through the same SQL fold, so a character whose query
 * fold and column fold would disagree cannot lose itself. Folding the query
 * in JavaScript against a separate dictionary was exactly that bug: `Ί`, `ΐ` and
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
  // nothing.
  if (query.includes("\u0000")) return sql`false`;
  // The sub-select folds the query once instead of once per row.
  return sql`position((select public.mytuums_search_fold(${query})) in public.mytuums_search_fold(${column})) > 0`;
}

/**
 * Whether `column` holds one game's tag, bounded as the tag parser
 * (`rankHashtagKeysIn` in feed-rank.ts) bounds it: `#doom` is not in
 * `#doometernal`, `#doom-way`, `#doomé` or `x#doom`. A key is `[a-z0-9]+`, so
 * no accent folding applies. A function call, not `~*`: the operator's row
 * estimate is near zero for a tag this selective, which costs the early-stopping
 * plan.
 *
 * shortcut: Postgres has no `\p{M}`/`\p{N}`, so `#doom²`, or a tag touching a
 * non-Latin combining mark, still counts, and so does a tag inside a URL.
 */
export function containsHashtag(column: SQLWrapper, key: string) {
  const pattern = `(?<![[:alnum:]_#\\u0300-\\u036f])#${key}(?![[:alnum:]_\\u0300-\\u036f-])`;
  return sql`regexp_like(${column}, ${pattern}, 'i')`;
}
