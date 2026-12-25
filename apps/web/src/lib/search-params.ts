import { stringifySearchWith } from "@tanstack/react-router";
import * as z from "zod/mini";

/**
 * The router's search-param codec: every query value in this app is text.
 *
 * TanStack Router's default parser JSON-parses each value, so a route's
 * `validateSearch` received `?error=true` as a boolean, `?postId=123` as a
 * number, and a 20-digit token as a number already rounded past
 * `Number.MAX_SAFE_INTEGER` — damage no schema can undo. The identifiers in
 * these URLs arrive from outside (an email link, Better Auth's redirect, the
 * Worker's sign-in gate), so they must be read as exactly the text the link
 * carried. `main.tsx` and the test router (`src/test/route-tree.tsx`) both pass
 * this pair to `createRouter`; each route's schema then narrows text.
 */

/**
 * The text inside a JSON string literal (`"1942"` → `1942`); throws for any
 * other input. The default serializer wrote text that would parse as JSON in
 * this quoted form (`?game=%221942%22`), and links minted that way are still
 * shared and bookmarked.
 */
function jsonStringContent(text: string): string {
  return z.string().parse(JSON.parse(text));
}

function readText(text: string): string {
  try {
    return jsonStringContent(text);
  } catch {
    return text;
  }
}

/**
 * Reads each query value as its text. The one decoding step unwraps a JSON
 * string literal, the default serializer's quoting. A repeated key keeps its
 * first value, the one `URLSearchParams.get` returns — so the router and
 * `postSignInDestination` (in `lib/redirect.ts`) read the same `redirect`.
 */
export function parseSearch(searchStr: string): Record<string, string> {
  const search = new Map<string, string>();
  for (const [key, text] of new URLSearchParams(searchStr)) {
    if (!search.has(key)) search.set(key, readText(text));
  }
  return Object.fromEntries(search);
}

/**
 * Writes text as itself, so an in-app link to `?token=12345678901234567890`
 * carries exactly that. Text that is itself a JSON string literal is quoted
 * once more, so `parseSearch`'s unwrapping gives it back unchanged.
 */
export const stringifySearch = stringifySearchWith(JSON.stringify, jsonStringContent);
