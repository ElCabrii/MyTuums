import { and, eq, ne, or, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { pushSubscription, session } from "@my-tuums/db/schema";
import { AppError } from "./errors.js";
import { withTransactionRetry, isUniqueViolation } from "./transactions.js";

/**
 * The Postgres port of `../push.ts`: one subscription per login session, and
 * the public key/config answer the browser's opt-in waits for.
 */

export async function pushStatus(
  db: Pick<PgDatabase, "select">,
  args: { viewerId: string; sessionId: string; publicKey: string | null },
) {
  const [subscription] = await db
    .select({ endpoint: pushSubscription.endpoint, key: pushSubscription.applicationServerKey })
    .from(pushSubscription)
    .where(
      and(
        eq(pushSubscription.sessionId, args.sessionId),
        eq(pushSubscription.userId, args.viewerId),
      ),
    );
  return {
    publicKey: args.publicKey ?? null,
    endpoint: subscription && subscription.key === args.publicKey ? subscription.endpoint : null,
  };
}

export async function subscribePush(
  db: PgDatabase,
  args: {
    userId: string;
    sessionId: string;
    publicKey: string | null;
    endpoint: string;
    applicationServerKey: string;
  },
) {
  if (!args.publicKey || args.applicationServerKey !== args.publicKey) {
    throw new AppError("PRECONDITION_FAILED");
  }
  try {
    return await withTransactionRetry(() =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: pushSubscription.id })
          .from(pushSubscription)
          .where(
            and(
              eq(pushSubscription.endpoint, args.endpoint),
              sql`${pushSubscription.sessionId} <> ${args.sessionId}`,
            ),
          );
        if (existing) throw new AppError("CONFLICT");

        const [active] = await tx
          .select({ id: session.id })
          .from(session)
          .where(
            and(
              eq(session.id, args.sessionId),
              eq(session.userId, args.userId),
              sql`${session.expiresAt} > clock_timestamp()`,
            ),
          )
          // A logout cannot delete the login, nor a second opt-in pass, before this commits.
          .for("update");
        if (!active) throw new AppError("UNAUTHORIZED");

        // Replacing an endpoint discards its queued work; retrying the same
        // opt-in preserves it.
        await tx
          .delete(pushSubscription)
          .where(
            and(
              eq(pushSubscription.sessionId, args.sessionId),
              or(
                ne(pushSubscription.endpoint, args.endpoint),
                ne(pushSubscription.applicationServerKey, args.applicationServerKey),
              ),
            ),
          );
        await tx
          .insert(pushSubscription)
          .values({
            id: crypto.randomUUID(),
            userId: args.userId,
            sessionId: args.sessionId,
            endpoint: args.endpoint,
            applicationServerKey: args.applicationServerKey,
          })
          .onConflictDoNothing({ target: pushSubscription.sessionId });
        return { enabled: true as const };
      }),
    );
  } catch (error) {
    if (error instanceof Error && isUniqueViolation(error)) throw new AppError("CONFLICT");
    throw error;
  }
}

export async function unsubscribePush(db: Pick<PgDatabase, "delete">, sessionId: string) {
  await db.delete(pushSubscription).where(eq(pushSubscription.sessionId, sessionId));
  return { enabled: false as const };
}
