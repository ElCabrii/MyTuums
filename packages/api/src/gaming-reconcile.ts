import { and, eq, lt, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { userGamingAccount } from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import type { GamingReconcileCounts } from "@my-tuums/observability";
import { createGamingClient, type GamingClient } from "./gaming-client.js";
import { runSql, textIn } from "./sql.js";

/**
 * The daily drift check with MyTuums-Gaming. The triggers and
 * `deliverGamingIntents` keep both sides equal, so this finds only what a
 * restored database, a manual edit or a bug left behind. Gaming lists link IDs
 * and nothing else, so its settings are checked by sending Core's again.
 * No database connection is open while Gaming answers.
 */

/** The most one `reconcileLinks` call may list. */
const LISTED_PER_STEP = 1000;
const CHECKED_PER_STEP = 100;
/** At most five calls at once, because Gaming's database allows few connections. */
const CONCURRENCY = 5;
// shortcut: a run stops after 50,000 listed and 5,000 checked links and logs `truncated`;
// continue in a second instance, as pruning does, once that appears.
const MAX_STEPS = 50;
/** Fewer orphans than this are always unlinked: a small batch is not a lost database. */
const REFUSAL_FLOOR = 20;

type WithDb = <T>(work: (db: PgDatabase) => Promise<T>) => Promise<T>;

/** What one step saves. `cursor` is where the next one starts; null ends the pass. */
export interface GamingReconcileStep {
  outcome: "complete" | "unavailable" | "refused";
  cursor: string | null;
  /** Links looked at. */
  seen: number;
  /** Links that drifted. */
  drifted: number;
  /** Links of Core that Gaming does not have. */
  missing: number;
}

/**
 * Queues the unlink of links only Gaming has. A link that is being made is never
 * one of them: its attempt is stored before Gaming hears of it, and is replaced by
 * the link or by an intent in one transaction. Gaming answered before this
 * statement reads the three tables, and link IDs are never reused, so an ID in
 * none of them can no longer become a link.
 */
async function unlinkOrphans(
  withDb: WithDb,
  gaming: GamingClient,
  after: string | undefined,
): Promise<GamingReconcileStep> {
  const listed = await gaming.call("reconcileLinks", { cursor: after, limit: LISTED_PER_STEP });
  if (!listed.ok) {
    return { outcome: "unavailable", cursor: null, seen: 0, drifted: 0, missing: 0 };
  }
  const { linkIds, nextCursor } = listed.data;
  // Orphans in bulk look like a Core database that lost its links, not like drift.
  const refusedFrom = Math.max(REFUSAL_FLOOR, Math.floor(linkIds.length / 2) + 1);
  const [{ orphans }] = await withDb((db) =>
    runSql<{ orphans: number }>(
      db,
      sql`with orphan as (
          select listed.link_id from unnest(${sql.param(linkIds)}::text[]) as listed (link_id)
          where not exists (select 1 from user_gaming_account where link_id = listed.link_id)
            and not exists (select 1 from gaming_link_attempt where link_id = listed.link_id)
            and not exists (select 1 from gaming_sync_intent where link_id = listed.link_id)
        ), queued as (
          insert into gaming_sync_intent (link_id, desired_state)
          select link_id, 'unlinked' from orphan
          where (select count(*) from orphan) < ${refusedFrom}
          on conflict (link_id) do nothing
        )
        select count(*)::int as orphans from orphan`,
    ),
  );
  return {
    outcome: orphans < refusedFrom ? "complete" : "refused",
    cursor: nextCursor,
    seen: linkIds.length,
    drifted: orphans,
    missing: 0,
  };
}

type CoreLink = {
  linkId: string;
  revision: number;
  publicProfile: boolean;
  paused: boolean;
};

/**
 * Sends Gaming the settings Core holds. One that is behind applies them at once.
 * One that is ahead would ignore every change until Core catches up, so the link's
 * revision goes past it and the trigger queues what Core holds by then.
 */
async function checkSettings(
  withDb: WithDb,
  gaming: GamingClient,
  after: string | undefined,
): Promise<GamingReconcileStep> {
  // `paused` as the 0017 trigger computes it, and committed together with `revision`.
  const links = await withDb((db) =>
    runSql<CoreLink>(
      db,
      sql`select link.link_id as "linkId", link.revision,
          link.public_stats_profile as "publicProfile",
          coalesce(owner.banned, false) or owner.deletion_requested_at is not null as paused
        from user_gaming_account link join "user" owner on owner.id = link.user_id
        where link.link_id > ${after ?? ""}
          and not exists (select 1 from gaming_sync_intent where link_id = link.link_id)
        order by link.link_id limit ${CHECKED_PER_STEP}`,
    ),
  );
  const ahead: { linkId: string; appliedRevision: number }[] = [];
  const unknown: string[] = [];
  let seen = 0;
  let isAnswering = true;
  for (let start = 0; isAnswering && start < links.length; start += CONCURRENCY) {
    const group = links.slice(start, start + CONCURRENCY);
    const answers = await Promise.all(
      group.map(({ linkId, revision, publicProfile, paused }) =>
        gaming.call("updateLinkPreferences", {
          linkId,
          linkRevision: revision,
          publicProfile,
          syncLibrary: true,
          paused,
        }),
      ),
    );
    for (const [index, { linkId, revision }] of group.entries()) {
      const answer = answers[index];
      if (answer.ok) {
        const { appliedRevision } = answer.data;
        if (appliedRevision > revision) ahead.push({ linkId, appliedRevision });
      } else if (answer.error.code === "NOT_FOUND") {
        unknown.push(linkId);
      } else {
        isAnswering = false;
        continue;
      }
      seen += 1;
    }
  }
  let drifted = 0;
  let missing = 0;
  if (ahead.length > 0 || unknown.length > 0) {
    await withDb(async (db) => {
      for (const { linkId, appliedRevision } of ahead) {
        // A change made meanwhile may be what Gaming applied: Core is then no longer behind.
        const raised = await db
          .update(userGamingAccount)
          .set({ revision: appliedRevision + 1 })
          .where(
            and(
              eq(userGamingAccount.linkId, linkId),
              lt(userGamingAccount.revision, appliedRevision),
            ),
          )
          .returning({ linkId: userGamingAccount.linkId });
        drifted += raised.length;
      }
      // Only counted. Core cannot make the link again without a new sign-in, and deleting it
      // would take someone's account off their profile. One unlinked meanwhile is not missing.
      missing = await db.$count(userGamingAccount, textIn(userGamingAccount.linkId, unknown));
    });
  }
  const isLastPage = links.length < CHECKED_PER_STEP;
  return {
    outcome: isAnswering ? "complete" : "unavailable",
    cursor: isLastPage ? null : (links.at(-1)?.linkId ?? null),
    seen,
    drifted,
    missing,
  };
}

/** `step` runs and saves one bounded piece of work, so a replayed Workflow does not repeat it. */
export async function reconcileGamingLinks({
  binding,
  withDb,
  step,
}: {
  binding: GamingInternalService | undefined;
  withDb: WithDb;
  step: (name: string, work: () => Promise<GamingReconcileStep>) => Promise<GamingReconcileStep>;
}): Promise<GamingReconcileCounts> {
  const counts = { listed: 0, orphans: 0, checked: 0, outdated: 0, missing: 0 };
  if (!binding) return { outcome: "unbound", ...counts };
  const gaming = createGamingClient(binding, { service: "jobs", requestId: crypto.randomUUID() });

  async function pass(name: string, run: typeof unlinkOrphans) {
    const total = { seen: 0, drifted: 0, missing: 0 };
    let cursor: string | undefined;
    for (let index = 0; index < MAX_STEPS; index += 1) {
      const after = cursor;
      const result = await step(`${name}-${index}`, () => run(withDb, gaming, after));
      total.seen += result.seen;
      total.drifted += result.drifted;
      total.missing += result.missing;
      if (result.outcome !== "complete" || result.cursor === null) {
        return { ...total, outcome: result.outcome };
      }
      cursor = result.cursor;
    }
    return { ...total, outcome: "truncated" as const };
  }

  const orphans = await pass("unlink-gaming-orphans", unlinkOrphans);
  counts.listed = orphans.seen;
  counts.orphans = orphans.drifted;
  // Without an answer the rest would fail too, and a doubtful Core must not send its settings.
  if (orphans.outcome === "unavailable" || orphans.outcome === "refused") {
    return { outcome: orphans.outcome, ...counts };
  }
  const settings = await pass("check-gaming-settings", checkSettings);
  counts.checked = settings.seen;
  counts.outdated = settings.drifted;
  counts.missing = settings.missing;
  return {
    outcome: settings.outcome === "complete" ? orphans.outcome : settings.outcome,
    ...counts,
  };
}
