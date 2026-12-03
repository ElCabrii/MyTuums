import { sql, type SQL } from "drizzle-orm";
import type { BadgeTier } from "../badges.js";
import type { PgTx } from "./transactions.js";

/**
 * The Postgres twin of `../badge-stamping.ts`. Run it in the same transaction
 * as the event that earns the tier, after that event's own deciding write.
 *
 * The author's row is locked first, in its own statement, so the follower
 * count is read after every earlier follow on this pair committed — that is
 * what makes two accounts crossing the same limit together stamp one tier,
 * not two. The insert keeps the highest earned tier; the delete then removes
 * every lower tier of the same family, so one family never holds two rows.
 *
 * One statement does both, because a transaction's trip budget matters
 * (docs/postgres-design.md, "Fewer trips"). A data-modifying CTE cannot see
 * another CTE's insert, so the insert is skipped unless the earned tier is
 * above the family's held maximum, and the delete compares against the
 * greater of the two. The net set is the same as D1's insert-then-delete.
 */
export function badgeTierEffect(args: {
  userId: string;
  tiers: readonly BadgeTier[];
  count: SQL<number>;
}): SQL {
  const ids = args.tiers.map((tier) => tier.id);
  const thresholds = args.tiers.map((tier) => tier.threshold);

  return sql`
    chosen as (
      select tier.id, tier.threshold
      from unnest(${sql.param(ids)}::text[], ${sql.param(thresholds)}::int[]) as tier(id, threshold)
      where tier.threshold < (${args.count})
      order by tier.threshold desc
      limit 1
    ),
    held as (
      select coalesce(max(held_tier.threshold), 0) as threshold
      from user_badge held
      join unnest(${sql.param(ids)}::text[], ${sql.param(thresholds)}::int[]) as held_tier(id, threshold)
        on held_tier.id = held.badge
      where held.user_id = ${args.userId}
    ),
    ins as (
      insert into user_badge (user_id, badge, earned_at)
      select ${args.userId}, chosen.id, clock_timestamp()
      from chosen
      where chosen.threshold > (select threshold from held)
      on conflict (user_id, badge) do nothing
    ),
    del as (
      delete from user_badge ub
      using unnest(${sql.param(ids)}::text[], ${sql.param(thresholds)}::int[]) as tier(id, threshold)
      where ub.user_id = ${args.userId}
        and ub.badge = tier.id
        and tier.threshold < greatest(
          (select threshold from held),
          coalesce((select threshold from chosen), 0))
    )`;
}

/** Lock the author, then stamp. The lock is its own first statement. */
export async function stampTierBadge(
  tx: PgTx,
  args: { userId: string; tiers: readonly BadgeTier[]; count: SQL<number> },
): Promise<void> {
  await tx.execute(sql`select id from "user" where id = ${args.userId} for no key update`);
  await tx.execute(sql`with ${badgeTierEffect(args)} select 1`);
}
