import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { deactivated } from "./visibility.js";

/** The transaction handle `PgDatabase.transaction` hands its callback. */
export type PgTx = Parameters<Parameters<PgDatabase["transaction"]>[0]>[0];

/** The two SQLSTATEs a whole transaction is replayed for (deadlock, serialization). */
const RETRYABLE_CODES = new Set(["40P01", "40001"]);

/** Lock a group in its own statement, so the caller's next check sees every committed departure. */
export async function lockGroup(tx: PgTx, conversationId: string): Promise<void> {
  await tx.execute(sql`
    select 1 from conversation where id = ${conversationId} and kind = 'group'
    for no key update`);
}

/** How many attempts a transaction gets in total, design rule 4. */
export const TRANSACTION_ATTEMPTS = 3;

export function isRetryableTransactionError(error: Error): boolean {
  // drizzle wraps the driver's error as `cause`, and node-postgres sets
  // `code` to a SQLSTATE string on a DatabaseError; both are their contract.
  const driver = error.cause instanceof Error ? error.cause : error;
  // SAFETY: the driver's DatabaseError carries `code` as a SQLSTATE string;
  // an Error without one simply yields undefined here.
  const { code } = driver as { code?: string };
  return code !== undefined && RETRYABLE_CODES.has(code);
}

/** True for a foreign-key violation (SQLSTATE 23503), raw or drizzle-wrapped. */
export function isForeignKeyViolation(error: Error): boolean {
  const driver = error.cause instanceof Error ? error.cause : error;
  // SAFETY: the driver's DatabaseError carries `code` as a SQLSTATE string.
  const { code } = driver as { code?: string };
  return code === "23503";
}

/** True for a unique-index violation (SQLSTATE 23505), raw or drizzle-wrapped. */
export function isUniqueViolation(error: Error): boolean {
  const driver = error.cause instanceof Error ? error.cause : error;
  // SAFETY: the driver's DatabaseError carries `code` as a SQLSTATE string.
  const { code } = driver as { code?: string };
  return code === "23505";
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
      if (
        attempt >= TRANSACTION_ATTEMPTS ||
        !(error instanceof Error) ||
        !isRetryableTransactionError(error)
      ) {
        throw error;
      }
    }
  }
}

export interface LockedUser {
  id: string;
  isPrivate: boolean | null;
  /** The owner asked for deletion and the grace period is running. */
  deactivated: boolean;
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
  const result = await tx.execute<{
    id: string;
    is_private: boolean | null;
    deactivated: boolean;
  }>(sql`
    select id, is_private, ${deactivated} as deactivated from "user"
    where id = any(${sql.param(ordered)})
    order by id
    for no key update`);
  const rows = result.rows.map((row) => ({
    id: row.id,
    isPrivate: row.is_private,
    deactivated: row.deactivated,
  }));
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

/** A locked account's moderation state, read after the row lock. */
export interface LockedUserState extends LockedUser {
  role: string | null;
  banned: boolean | null;
  banExpires: Date | null;
}

/**
 * Lock the given accounts in ID order and return the state moderation checks.
 * This is `lockUsers` with the columns moderation needs; it is a separate
 * helper so the relationship writers keep their narrower lock.
 */
export async function lockUserState(
  tx: PgTx,
  ids: readonly string[],
): Promise<{ rows: LockedUserState[]; byId: Map<string, LockedUserState> }> {
  const ordered = [...new Set(ids)].sort();
  const result = await tx.execute<{
    id: string;
    is_private: boolean | null;
    role: string | null;
    banned: boolean | null;
    ban_expires: Date | string | null;
    deactivated: boolean;
  }>(sql`
    select id, is_private, role, banned, ban_expires, ${deactivated} as deactivated
    from "user"
    where id = any(${sql.param(ordered)})
    order by id
    for no key update`);
  const rows = result.rows.map((row) => ({
    id: row.id,
    isPrivate: row.is_private,
    deactivated: row.deactivated,
    role: row.role,
    banned: row.banned,
    banExpires: row.ban_expires === null ? null : new Date(row.ban_expires),
  }));
  return { rows, byId: new Map(rows.map((row) => [row.id, row])) };
}
