import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * Text matching. The column and the bound query go through the same SQL fold,
 * so a character whose query fold and column fold would disagree cannot lose
 * itself. Folding the query in JavaScript against a separate dictionary was
 * exactly that bug: `Ί`, `ΐ` and `ϊ` fold to a form the SQL fold does not produce.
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

export const foldText = (text: SQLWrapper) => sql`public.mytuums_search_fold(${text})`;

export function containsText(column: SQLWrapper, query: string) {
  return containsFolded(foldText(column), query);
}

function containsFolded(folded: SQLWrapper, query: string) {
  // Postgres cannot bind NUL at all (22021). A query containing one matches
  // nothing.
  if (query.includes("\u0000")) return sql`false`;
  // The sub-select folds the query once instead of once per row.
  return sql`position((select public.mytuums_search_fold(${query})) in ${folded}) > 0`;
}

/**
 * `containsText` for text that has a trigram index (`post_search_idx`, `user_name_search_idx`,
 * `user_username_search_idx`): the same matches, but the index finds them, and it only answers
 * `LIKE`. `folded` is the expression the index holds. Escape after the fold, never before, because
 * the fold turns `％` into `%`. The query gets no sub-select: the planner must see the pattern to
 * know how common it is.
 *
 * The index needs three letters or digits in a row, each with any combining marks. Without them it
 * would hand over every row and be slower than no index, so those searches keep `position()`.
 * `\p{Nd}` and not `\p{N}`: the index ignores `²` and `①`.
 */
export function containsIndexed(folded: SQLWrapper, query: string) {
  if (query.includes("\u0000") || !/(?:[\p{L}\p{Nd}]\p{M}*){3}/u.test(query)) {
    return containsFolded(folded, query);
  }
  return sql`${folded} like
    ('%' || regexp_replace(public.mytuums_search_fold(${query}), '([\\\\%_])', '\\\\\\1', 'g') || '%')`;
}

export const containsPostText = (content: SQLWrapper, query: string) =>
  containsIndexed(foldText(content), query);

/**
 * Whether `column` holds one game's tag, bounded as the tag parser
 * (`rankHashtagKeysIn` in feed-rank.ts) bounds it: `#doom` is not in
 * `#doometernal`, `#doom-way`, `#doomé` or `x#doom`. A key is `[a-z0-9]+`, so
 * no accent folding applies. It never misses a tag the parser finds: Postgres
 * counts circled and squared letters (`🅱`) as letters and the parser does not,
 * so they are listed as boundaries.
 *
 * The regular expression decides; the folded search after it, which only runs
 * on its matches and always agrees, is there for the planner. Alone,
 * `regexp_like` counts as almost free and `~*` as almost never true, and either
 * makes a popular tag read every post instead of stopping early.
 *
 * shortcut: Postgres has no `\p{M}`/`\p{N}`, so `#doom²`, or a tag touching a
 * non-Latin combining mark, still counts, and so does a tag inside a URL.
 */
export function containsHashtag(column: SQLWrapper, key: string) {
  const symbols = String.raw`[\u24b6-\u24e9\U0001f130-\U0001f189]`;
  const word = String.raw`[:alnum:]_\u0300-\u036f`;
  const pattern = `(^|[^#${word}]|${symbols})#${key}($|[^${word}-]|${symbols})`;
  return sql`case when regexp_like(${column}, ${pattern}, 'i')
    then position(${`#${key}`} in public.mytuums_search_fold(${column})) else 0 end > 0`;
}
