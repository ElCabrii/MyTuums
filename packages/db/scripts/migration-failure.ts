import { z } from "zod";
import { MigrationFailedError } from "../src/migrate.js";

const migrationTag = z.string().regex(/^[0-9]{4}_[A-Za-z0-9_]{1,80}$/);
const databaseCode = z.object({ code: z.string().regex(/^[A-Z0-9_]{1,40}$/) });
const withMessage = z.object({ message: z.string() });
const withCause = z.object({ cause: z.unknown() });
/** D1 appends the SQLite code to its message, after the last colon. */
const messageTail = /: ([A-Z0-9_]{1,40})$/;

function databaseCodeOf(cause: unknown, depth = 0): string | undefined {
  const structured = databaseCode.safeParse(cause).data?.code;
  if (structured) return structured;
  const message = withMessage.safeParse(cause).data?.message;
  const tail = message === undefined ? undefined : messageTail.exec(message)?.at(1);
  if (tail) return tail;
  if (depth >= 2) return undefined;
  return databaseCodeOf(withCause.safeParse(cause).data?.cause, depth + 1);
}

/**
 * The failed file and a database error code; never its message, SQL,
 * parameters, account id, token or stack.
 */
export function describeMigrationFailure(cause: unknown): string | undefined {
  if (!(cause instanceof MigrationFailedError)) return undefined;
  const tag = migrationTag.safeParse(cause.tag).data;
  if (!tag) return undefined;
  const code = databaseCodeOf(cause.cause);
  return code ? `Migration ${tag}.sql failed (${code}).` : `Migration ${tag}.sql failed.`;
}
