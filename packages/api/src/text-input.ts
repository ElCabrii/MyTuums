import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { containsNullCharacter, NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";

/**
 * The one rule every free-text input people write carries.
 *
 * Postgres cannot store U+0000 in a text column, so a NUL is refused as a clear
 * BAD_REQUEST at the schema rather than surfacing later as a database error
 * (D1 tolerates the byte today, which is exactly why this must be enforced in
 * code, not left to the store). Throwing the refusal from the transform — an
 * explicit error rather than a Zod issue — is what keeps the message; oRPC
 * replaces a normal validation failure's message with "Input validation
 * failed". The predicate and the sentence live in `@my-tuums/auth/rules`,
 * shared with the Better Auth profile hooks.
 *
 * Search queries are deliberately NOT wrapped: a NUL query answers no matches,
 * never an error. See the search handlers' early returns.
 */
export function textInput<T extends z.ZodString>(schema: T) {
  const maximum = schema.maxLength ?? Infinity;
  return (
    schema
      // Zod 4.6 counts code points; the website's counter and these limits use `.length`.
      .refine((value) => value.length <= maximum)
      .transform((value) => {
        if (containsNullCharacter(value)) {
          throw new ORPCError("BAD_REQUEST", { message: NULL_CHARACTER_MESSAGE });
        }
        return value;
      })
  );
}
