/**
 * Refuse U+0000 before any Better Auth endpoint runs.
 *
 * Postgres cannot store the character in a text column and cannot bind it as
 * a parameter (SQLSTATE 22021), so on the Postgres instance a NUL in an email,
 * name, handle, bio or any other written string used to answer 500. On D1 it
 * was silently stored, which is not a promise for the move either.
 *
 * A global `hooks.before` is the one place that sees every endpoint — core
 * and plugin — on both stores, after the body is parsed and before the
 * endpoint handler (and therefore any session read or database write). A
 * `databaseHooks.user.*.before` would miss the many writes that are not user
 * rows (verification, session, passkey, two-factor) and a per-endpoint guard
 * would have to be re-added for every plugin.
 */
import { APIError, createAuthMiddleware } from "better-auth/api";
import { containsNullCharacter, NULL_CHARACTER_MESSAGE } from "./rules.js";

/** The same shape the oRPC input guard walks, with the same depth bound. */
type AuthValue =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined
  | File
  | Blob
  | Date
  | Map<string, AuthValue>
  | readonly AuthValue[]
  | { readonly [key: string]: AuthValue };

const MAX_INPUT_DEPTH = 32;

/** The text value of a string primitive (or boxed string), without a runtime `typeof` branch. */
function stringValue(value: AuthValue | undefined): string | null {
  return Object.prototype.toString.call(value) === "[object String]"
    ? String.prototype.valueOf.call(value)
    : null;
}

function isPlainObject(value: AuthValue): value is { readonly [key: string]: AuthValue } {
  return (
    value !== null &&
    value !== undefined &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/**
 * True when a string anywhere in the value carries U+0000. Bytes and
 * non-plain values (File, Blob, Date, Map, class instances) are not text and
 * are never walked. Deeper than the walk allows is refused too: input this
 * walk cannot inspect is not one it can promise is NUL-free.
 */
function hasNullCharacter(value: AuthValue | undefined, depth = 0): boolean {
  if (depth > MAX_INPUT_DEPTH) return true;
  const text = stringValue(value);
  if (text !== null) return containsNullCharacter(text);
  if (
    value instanceof File ||
    value instanceof Blob ||
    value instanceof Date ||
    value instanceof Map
  ) {
    return false;
  }
  if (Array.isArray(value)) {
    const items: readonly AuthValue[] = value;
    return items.some((item) => hasNullCharacter(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const record: { readonly [key: string]: AuthValue } = value;
    return Object.values(record).some((item) => hasNullCharacter(item, depth + 1));
  }
  return false;
}

export const rejectNullCharacters = createAuthMiddleware((ctx) => {
  // SAFETY: Better Auth's parsed request context carries body, query and path
  // params; its middleware type does not name all three, and the values are
  // the already-parsed JSON body / query record.
  const { body, query, params } = ctx as {
    body?: AuthValue;
    query?: AuthValue;
    params?: AuthValue;
  };
  if (hasNullCharacter(body) || hasNullCharacter(query) || hasNullCharacter(params)) {
    throw new APIError("BAD_REQUEST", { message: NULL_CHARACTER_MESSAGE });
  }
  return Promise.resolve();
});
