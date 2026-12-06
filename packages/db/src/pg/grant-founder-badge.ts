import { sql } from "drizzle-orm";
import type { PgDatabase } from "./client.js";
import { FounderGrantError } from "../grant-founder-badge.js";

const FOUNDER_BADGE = "founder";
const FOUNDER_GRANT_LIMIT = 3;
const FOUNDER_LOCK = "mytuums_founder_grant";

/**
 * The Postgres twin of `grantFounderBadge`: one transaction advisory lock
 * makes a concurrent pair serialize, so the third slot cannot be handed to
 * two accounts. The composite key still refuses a second grant.
 */
export async function grantFounderBadgePg(db: PgDatabase, username: string): Promise<string> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${FOUNDER_LOCK}))`);
    const targets = await tx.execute<{ id: string; name: string | null; badge: string | null }>(sql`
      select u.id, u.name, ub.badge
      from "user" u
      left join user_badge ub on ub.user_id = u.id and ub.badge = ${FOUNDER_BADGE}
      where u.username = ${username}`);
    const target = targets.rows[0];
    if (!target) throw new FounderGrantError(`No user with username "${username}".`);
    if (target.badge !== null)
      throw new FounderGrantError(
        `"${username}" already carries the Founder badge — it is granted exactly once per account.`,
      );
    const granted = await tx.execute<{ user_id: string }>(sql`
      insert into user_badge (user_id, badge, earned_at)
      select ${target.id}, ${FOUNDER_BADGE}, date_trunc('milliseconds', clock_timestamp())
      where (select count(*) from user_badge where badge = ${FOUNDER_BADGE}) < ${FOUNDER_GRANT_LIMIT}
      on conflict (user_id, badge) do nothing
      returning user_id`);
    if (!granted.rows[0]) {
      throw new FounderGrantError(
        `All ${FOUNDER_GRANT_LIMIT} Founder grants are spent — the badge exists on at most three accounts.`,
      );
    }
    return `${username}${target.name ? ` (${target.name})` : ""} is a Founder`;
  });
}

export { FounderGrantError } from "../grant-founder-badge.js";
