import { sql, type SQLWrapper } from "drizzle-orm";
import { SEARCH_FOLDING } from "../search-folding.generated.js";

/**
 * The Postgres half of `../search-text.ts`. Both sides match literal
 * substrings case- and accent-insensitively; the difference is where the fold
 * runs:
 *
 * - SQL: `public.mytuums_search_fold` (migration 0003) is
 *   `casefold(unaccent(...))` plus the final-sigma fold, one immutable
 *   function for every caller.
 * - JS: the query is folded with the same generated dictionary before it is
 *   bound, so the needle never touches wildcard or escape syntax.
 *
 * The dictionary is the D1 one: `SEARCH_FOLDING` already maps both sigma forms
 * to `Σ`, so lowering its result again lands on the SQL function's `σ`.
 */
export function foldSearchQuery(value: string): string {
  // Lowercase one character at a time. Lowercasing the joined string would
  // apply Greek's final-sigma rule to a trailing Σ, while the SQL function
  // lowercases each code point independently.
  return Array.from(value, (character) => {
    const folded =
      SEARCH_FOLDING.get(character) ??
      character.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    return folded.toLowerCase();
  }).join("");
}

export function matchesUsernamePrefix(column: SQLWrapper, query: string) {
  const prefix = query
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
  return sql`${column} >= ${prefix} and ${column} < ${`${prefix}\uffff`}`;
}

export function containsText(column: SQLWrapper, query: string) {
  // Postgres cannot bind NUL at all (22021). A query containing one matches
  // nothing, exactly like the D1 folder's answer.
  if (query.includes("\u0000")) return sql`false`;
  return sql`position(${foldSearchQuery(query)} in public.mytuums_search_fold(${column})) > 0`;
}
