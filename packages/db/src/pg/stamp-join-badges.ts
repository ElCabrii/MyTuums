import { ne, sql } from "drizzle-orm";
import type { PgDatabase } from "./client.js";
import { EARLY_ACCESS_RANK, joinBadgeForRank } from "../join-badge-rules.js";
import { user, userBadge } from "./schema/index.js";

/**
 * The Postgres half of `../stamp-join-badges.ts`: same ranks, same capped
 * count, same tolerate-a-tie posture. It lives beside the D1 implementation
 * until plan 002's later step swaps the app over.
 */
export async function stampJoinBadgesPg(db: PgDatabase, userId: string): Promise<void> {
  const preceding = db
    .select({ one: sql`1` })
    .from(user)
    .where(ne(user.id, userId))
    .limit(EARLY_ACCESS_RANK)
    .as("preceding");
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(preceding);

  const badge = joinBadgeForRank(row.count);
  if (badge === null) return;

  await db.insert(userBadge).values({ userId, badge }).onConflictDoNothing();
}
