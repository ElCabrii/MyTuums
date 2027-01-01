import { and, eq, notExists, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { gamingSyncIntent, userGamingAccount } from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import type { GamingDeliveryCounts } from "@my-tuums/observability";
import { createGamingClient, type GamingClient } from "./gaming-client.js";
import { runSql } from "./sql.js";

/**
 * Tells MyTuums-Gaming what the triggers queued (0017, 0020, 0028): settings, pauses and
 * unlinks. Core never gives an intent up, because an unlink is the deletion of
 * someone's data; `oldestPendingHours` is what shows a stuck one.
 */

const BATCH = 25;
/** At most five calls at once, because Gaming's database allows few connections. */
const CONCURRENCY = 5;

type Intent = Pick<
  typeof gamingSyncIntent.$inferSelect,
  "linkId" | "desiredState" | "revision" | "payload"
>;

/** Deletes sign-ins nobody finished and gives up the ones whose answer never came. */
async function settleAttempts(db: PgDatabase): Promise<number> {
  // A publication in progress holds its attempt's lock, so both skip it.
  await db.execute(sql`
    delete from gaming_link_attempt where link_id in (
      select link_id from gaming_link_attempt
      where status <> 'verifying' and expires_at < clock_timestamp()
      order by expires_at, link_id limit 1000 for update skip locked)`);
  // Deleted while still `verifying`: that is what queues the undo.
  const stuck = await runSql<{ link_id: string }>(
    db,
    sql`delete from gaming_link_attempt where link_id in (
      select link_id from gaming_link_attempt
      where status = 'verifying'
        and coalesce(commit_before, expires_at) + interval '2 minutes' < clock_timestamp()
      limit 1000 for update skip locked)
    returning link_id`,
  );
  return stuck.length;
}

/** One statement, so the claim is committed before the first call. */
function claimIntents(db: PgDatabase): Promise<Intent[]> {
  return runSql<Intent>(
    db,
    sql`update gaming_sync_intent as intent
      set lease_until = clock_timestamp() + interval '2 minutes'
      from (
        select link_id from gaming_sync_intent
        where next_attempt_at <= clock_timestamp()
          and (lease_until is null or lease_until <= clock_timestamp())
        order by next_attempt_at, link_id
        limit ${BATCH}
        for update skip locked
      ) as due
      where intent.link_id = due.link_id
      returning intent.link_id as "linkId", intent.desired_state as "desiredState",
        intent.revision, intent.payload`,
  );
}

async function send(
  gaming: GamingClient,
  { linkId, desiredState, revision, payload }: Intent,
): Promise<"delivered" | "missing" | "failed"> {
  if (desiredState === "unlinked") {
    const unlinked = await gaming.call("unlinkAccount", { linkId });
    return unlinked.ok ? "delivered" : "failed";
  }
  const updated = await gaming.call("updateLinkPreferences", {
    linkId,
    linkRevision: revision,
    publicProfile: payload.publicProfile === true,
    syncLibrary: payload.syncLibrary === true,
    // Always said: Gaming keeps the counts it has when this is missing.
    syncAchievements: payload.syncAchievements === true,
    // The same for the matches.
    syncDota2: payload.syncDota2 === true,
    paused: desiredState === "paused",
  });
  if (updated.ok) return "delivered";
  return updated.error.code === "NOT_FOUND" ? "missing" : "failed";
}

export async function deliverGamingIntents(
  db: PgDatabase,
  binding: GamingInternalService | undefined,
): Promise<GamingDeliveryCounts> {
  const stuckAttemptsCleaned = await settleAttempts(db);
  // Without a service nothing is claimed, so the queue waits with no attempt used up.
  const intents = binding ? await claimIntents(db) : [];
  const gaming = createGamingClient(binding, { service: "jobs", requestId: crypto.randomUUID() });
  let delivered = 0;
  for (let start = 0; start < intents.length; start += CONCURRENCY) {
    const group = intents.slice(start, start + CONCURRENCY);
    const outcomes = await Promise.all(group.map((intent) => send(gaming, intent)));
    // One by one: this runs on a single connection.
    for (const [index, intent] of group.entries()) {
      // A newer change replaces the row while Gaming answers, and must still go out.
      const sent = and(
        eq(gamingSyncIntent.linkId, intent.linkId),
        eq(gamingSyncIntent.revision, intent.revision),
        eq(gamingSyncIntent.desiredState, intent.desiredState),
      );
      const outcome = outcomes[index];
      if (outcome !== "failed") {
        const link = db
          .select({ linkId: userGamingAccount.linkId })
          .from(userGamingAccount)
          .where(eq(userGamingAccount.linkId, intent.linkId));
        // Settings Gaming has no link for are dropped only when Core has none either.
        const done = await db
          .delete(gamingSyncIntent)
          .where(outcome === "missing" ? and(sent, notExists(link)) : sent)
          .returning({ linkId: gamingSyncIntent.linkId });
        if (outcome === "delivered" || done.length > 0) {
          delivered += 1;
          continue;
        }
      }
      // 1, 2, 4 … 60 minutes. The exponent is capped too, or it would overflow after weeks.
      await db
        .update(gamingSyncIntent)
        .set({
          attempts: sql`${gamingSyncIntent.attempts} + 1`,
          nextAttemptAt: sql`clock_timestamp()
            + least(60, power(2, least(${gamingSyncIntent.attempts}, 6))) * interval '1 minute'`,
          leaseUntil: null,
        })
        .where(sent);
    }
  }
  const [pending] = await runSql<{ hours: number }>(
    db,
    sql`select coalesce(floor(extract(epoch from clock_timestamp() - min(created_at)) / 3600), 0)::int
      as hours from gaming_sync_intent`,
  );
  return {
    attempted: intents.length,
    delivered,
    failed: intents.length - delivered,
    stuckAttemptsCleaned,
    oldestPendingHours: pending.hours,
  };
}
