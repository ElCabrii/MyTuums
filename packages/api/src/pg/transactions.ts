import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";

/** The transaction handle `PgDatabase.transaction` hands its callback. */
export type PgTx = Parameters<Parameters<PgDatabase["transaction"]>[0]>[0];

/** The two SQLSTATEs a whole transaction is replayed for (deadlock, serialization). */
const RETRYABLE_CODES = new Set(["40P01", "40001"]);

/** How many attempts a transaction gets in total, design rule 4. */
export const TRANSACTION_ATTEMPTS = 3;

export function isRetryableTransactionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  if (typeof code === "string" && RETRYABLE_CODES.has(code)) return true;
  return cause !== undefined && cause !== error && isRetryableTransactionError(cause);
}

/**
 * Replay the whole transaction on `40P01` (deadlock) and `40001`
 * (serialization failure), at most three attempts, through this one helper.
 * Anything else, and a third refusal, reaches the caller unchanged so a real
 * deadlock is never hidden.
 */
export async function withTransactionRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= TRANSACTION_ATTEMPTS || !isRetryableTransactionError(error)) throw error;
    }
  }
}

export interface LockedUser {
  id: string;
  isPrivate: boolean | null;
}

/**
 * Lock both users in ID order in one statement, then read their state. This
 * is the first statement of every relationship write, so two writers on the
 * same pair serialize before either checks anything (design rule 1).
 */
export async function lockUsers(
  tx: PgTx,
  ids: readonly string[],
): Promise<{ rows: LockedUser[]; byId: Map<string, LockedUser> }> {
  const ordered = [...new Set(ids)].sort();
  const result = await tx.execute<{ id: string; is_private: boolean | null }>(sql`
    select id, is_private from "user"
    where id = any(${sql.param(ordered)})
    order by id
    for no key update`);
  const rows = result.rows.map((row) => ({ id: row.id, isPrivate: row.is_private }));
  return { rows, byId: new Map(rows.map((row) => [row.id, row])) };
}

/**
 * The relationship transaction: retry wrapper, then the pair lock, then the
 * caller's check-and-write. Every follow, request and block write goes
 * through this one shape.
 */
export function relationshipTransaction<T>(
  db: PgDatabase,
  a: string,
  b: string,
  run: (tx: PgTx, users: Map<string, LockedUser>) => Promise<T>,
): Promise<T> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const locked = await lockUsers(tx, [a, b]);
      return run(tx, locked.byId);
    }),
  );
}
