import { ne, sql } from "drizzle-orm";
import type { PgDatabase } from "./index.js";
import { EARLY_ACCESS_RANK, joinBadgeForRank } from "./join-badge-rules.js";
import { user, userBadge } from "./schema/index.js";

/**
 * Stamps the join badge for a new account: ranks from `join-badge-rules.ts`,
 * a capped count, and a tolerate-a-tie posture.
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
