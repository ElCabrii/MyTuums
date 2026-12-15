import { z } from "zod";

/**
 * Postgres cannot store U+0000 in a text column and cannot bind it as a
 * parameter: SQLSTATE 22021 would surface as a 500. Every string anywhere in
 * an input is therefore refused here, before any handler or query — nested
 * objects and arrays included, File/Blob bytes excluded (they are not text).
 * A NUL in a `q` search query is the one deliberate exception: search answers
 * "no matches" (an empty list), exactly as it does on D1.
 */
export type InputTree =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined
  | File
  | Blob
  | Date
  | Map<string, InputTree>
  | readonly InputTree[]
  | { readonly [key: string]: InputTree };

const STRING = z.string();
const MAX_INPUT_DEPTH = 32;

function isPlainObject(value: InputTree): value is { readonly [key: string]: InputTree } {
  return (
    value !== null &&
    value !== undefined &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/** True when a NUL appears in any string of the input, at any depth. */
export function containsNul(input: InputTree | undefined, depth = 0): boolean {
  // Deeper than the walk allows is refused too: an input this tool cannot
  // inspect is not one it can promise is NUL-free.
  if (depth > MAX_INPUT_DEPTH) return true;
  const string = STRING.safeParse(input);
  if (string.success) return string.data.includes("\u0000");
  // Bytes and non-plain values (File, Blob, Date, Map, class instances) are
  // not text and are never walked.
  if (
    input instanceof File ||
    input instanceof Blob ||
    input instanceof Date ||
    input instanceof Map
  ) {
    return false;
  }
  if (Array.isArray(input)) {
    const items: readonly InputTree[] = input;
    return items.some((item) => containsNul(item, depth + 1));
  }
  if (isPlainObject(input)) {
    const record: { readonly [key: string]: InputTree } = input;
    return Object.values(record).some((item) => containsNul(item, depth + 1));
  }
  return false;
}
