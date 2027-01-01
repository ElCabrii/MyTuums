import { and, eq, lt, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { gamingSyncIntent, userGamingAccount } from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import type { GamingReconcileCounts } from "@my-tuums/observability";
import { createGamingClient, type GamingClient } from "./gaming-client.js";
import { runSql, textIn } from "./sql.js";
import { withTransactionRetry } from "./transactions.js";

/**
 * The daily drift check with MyTuums-Gaming. The triggers and
 * `deliverGamingIntents` keep both sides equal, so this finds only what a
 * restored database, a manual edit or a bug left behind. It is also the only way an
 * opt-out made in Gaming reaches Core. Gaming lists link IDs and nothing else, so its
 * settings are checked by sending Core's again.
 * No database connection is open while Gaming answers.
 */

/** The most one `reconcileLinks` call may list. */
const LISTED_PER_STEP = 1000;
/** Under the 32 Service Binding calls Cloudflare allows one invocation. */
const CHECKED_PER_STEP = 25;
/** Links ended by one transaction. Each takes the match cards or Steam games it posted with it. */
const ENDED_PER_STEP = 100;
/** At most five calls at once, because Gaming's database allows few connections. */
const CONCURRENCY = 5;
// shortcut: a run stops after 50,000 listed and 5,000 checked links and logs `truncated`;
// continue in a second instance, as pruning does, once that appears.
const MAX_LISTING_STEPS = 50;
const MAX_SETTINGS_STEPS = 200;
/** Revisions are int32 and every later ban adds one, so Core never follows Gaming near the end. */
const MAX_FOLLOWED_REVISION = 2_000_000_000;

type WithDb = <T>(work: (db: PgDatabase) => Promise<T>) => Promise<T>;

/** What one step saves. `cursor` is where the next one starts; null ends the pass. */
export interface GamingReconcileStep {
  cursor: string | null;
  /** Links looked at. */
  seen: number;
  /** Link IDs only Gaming has. */
  orphans: string[];
  /** Links of Core that Gaming says have ended. */
  ended: string[];
  /** Links Gaming holds newer settings for. */
  outdated: number;
  /** Links of Core that Gaming does not have. */
  missing: number;
}

const NOTHING: GamingReconcileStep = {
  cursor: null,
  seen: 0,
  orphans: [],
  ended: [],
  outdated: 0,
  missing: 0,
};

/** Thrown by a step so that the Workflow tries it again. */
class GamingUnavailableError extends Error {
  static readonly NAME = "GamingUnavailableError";
  override name = GamingUnavailableError.NAME;
}

/** A Workflow gives a step's error back without its class, but its text names it. */
const isUnavailable = ({ name, message }: Error) =>
  name === GamingUnavailableError.NAME || message.includes(GamingUnavailableError.NAME);

/**
 * Those of `linkIds` only Gaming has. A link that is being made is never one of
 * them: its attempt is stored before Gaming hears of it, and is replaced by the
 * link or by an intent in one transaction. Gaming listed the IDs before this
 * reads the three tables in one statement, and link IDs are never reused, so an
 * ID in none of them can no longer become a link.
 */
const orphansOf = (linkIds: string[]) => sql`
  select listed.link_id from unnest(${sql.param(linkIds)}::text[]) as listed (link_id)
  where not exists (select 1 from user_gaming_account where link_id = listed.link_id)
    and not exists (select 1 from gaming_link_attempt where link_id = listed.link_id)
    and not exists (select 1 from gaming_sync_intent where link_id = listed.link_id)`;

async function listLinks(
  withDb: WithDb,
  gaming: GamingClient,
  after: string | undefined,
): Promise<GamingReconcileStep> {
  const listed = await gaming.call("reconcileLinks", { cursor: after, limit: LISTED_PER_STEP });
  if (!listed.ok) throw new GamingUnavailableError();
  const { linkIds, endedLinkIds = [], nextCursor } = listed.data;
  const { orphans, ended } = await withDb(async (db) => ({
    orphans: await runSql<{ link_id: string }>(db, orphansOf(linkIds)),
    // Gaming also lists the links that were unlinked here, which Core no longer has.
    ended: await db
      .select({ linkId: userGamingAccount.linkId })
      .from(userGamingAccount)
      .where(textIn(userGamingAccount.linkId, endedLinkIds)),
  }));
  return {
    ...NOTHING,
    cursor: nextCursor,
    seen: linkIds.length,
    orphans: orphans.map((orphan) => orphan.link_id),
    ended: ended.map(({ linkId }) => linkId),
  };
}

/**
 * So many orphans look like a Core database that lost its links, not like drift; so many
 * of Core's links ended look like a fault in Gaming, not like people opting out.
 */
const looksWiped = (all: number, gone: number) =>
  (gone >= 20 && gone * 2 > all) || (gone >= 5 && gone === all);

/** Deletes links that already ended in Gaming; the match cards and Steam games they posted cascade. */
const endLinks = (db: PgDatabase, linkIds: string[]) =>
  withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const deleted = await tx
        .delete(userGamingAccount)
        .where(textIn(userGamingAccount.linkId, linkIds))
        .returning({ linkId: userGamingAccount.linkId });
      // The delete's trigger has just queued an unlink that Gaming needs no more.
      await tx.delete(gamingSyncIntent).where(
        textIn(
          gamingSyncIntent.linkId,
          deleted.map(({ linkId }) => linkId),
        ),
      );
    }),
  );

type CoreLink = {
  linkId: string;
  revision: number;
  publicProfile: boolean;
  syncAchievements: boolean;
  syncDota2: boolean;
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
  // `paused` as the trigger of 0028 computes it, and committed together with `revision`.
  const links = await withDb((db) =>
    runSql<CoreLink>(
      db,
      sql`select link.link_id as "linkId", link.revision,
          link.public_stats_profile as "publicProfile",
          link.achievements_consented_at is not null as "syncAchievements",
          link.dota2_consented_at is not null as "syncDota2",
          owner.banned or owner.deletion_requested_at is not null as paused
        from user_gaming_account link join "user" owner on owner.id = link.user_id
        where link.link_id > ${after ?? ""}
          and not exists (select 1 from gaming_sync_intent where link_id = link.link_id)
        order by link.link_id limit ${CHECKED_PER_STEP}`,
    ),
  );
  const ahead: { linkId: string; appliedRevision: number }[] = [];
  const unknown: string[] = [];
  for (let start = 0; start < links.length; start += CONCURRENCY) {
    const group = links.slice(start, start + CONCURRENCY);
    const answers = await Promise.all(
      group.map(({ linkId, revision, publicProfile, syncAchievements, syncDota2, paused }) =>
        gaming.call("updateLinkPreferences", {
          linkId,
          linkRevision: revision,
          publicProfile,
          syncLibrary: true,
          syncAchievements,
          // Gaming takes a missing one for "unchanged", and a drift would never be corrected.
          syncDota2,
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
        // Before anything is written in Core, so the next try sees and counts the same links.
        throw new GamingUnavailableError();
      }
    }
  }
  let outdated = 0;
  let missing = 0;
  if (ahead.length > 0 || unknown.length > 0) {
    await withDb(async (db) => {
      for (const { linkId, appliedRevision } of ahead) {
        if (appliedRevision > MAX_FOLLOWED_REVISION) {
          outdated += 1;
          continue;
        }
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
        outdated += raised.length;
      }
      // Only counted. Core cannot make the link again without a new sign-in, and deleting it
      // would take someone's account off their profile. One unlinked meanwhile is not missing.
      missing = await db.$count(userGamingAccount, textIn(userGamingAccount.linkId, unknown));
    });
  }
  const isLastPage = links.length < CHECKED_PER_STEP;
  return {
    ...NOTHING,
    cursor: isLastPage ? null : (links.at(-1)?.linkId ?? null),
    seen: links.length,
    outdated,
    missing,
  };
}

/**
 * `step` runs and saves one bounded piece of work, so a replayed Workflow does not
 * repeat it. It may try again when the work throws.
 */
export async function reconcileGamingLinks({
  binding,
  withDb,
  step,
}: {
  binding: GamingInternalService | undefined;
  withDb: WithDb;
  step: (name: string, work: () => Promise<GamingReconcileStep>) => Promise<GamingReconcileStep>;
}): Promise<GamingReconcileCounts> {
  const counts = { listed: 0, orphans: 0, ended: 0, checked: 0, outdated: 0, missing: 0 };
  if (!binding) return { outcome: "unbound", ...counts };
  const gaming = createGamingClient(binding, { service: "jobs", requestId: crypto.randomUUID() });

  /** Runs pages until the last one, the cap, or a step whose tries are all spent. */
  async function pass(
    name: string,
    maxSteps: number,
    run: typeof listLinks,
    add: (page: GamingReconcileStep) => void,
  ): Promise<"complete" | "truncated" | "unavailable"> {
    let cursor: string | undefined;
    for (let index = 0; index < maxSteps; index += 1) {
      const after = cursor;
      try {
        const page = await step(`${name}-${index}`, () => run(withDb, gaming, after));
        add(page);
        if (page.cursor === null) return "complete";
        cursor = page.cursor;
      } catch (error) {
        if (error instanceof Error && isUnavailable(error)) return "unavailable";
        throw error;
      }
    }
    return "truncated";
  }

  const orphans: string[] = [];
  const ended: string[] = [];
  const listing = await pass("list-gaming-links", MAX_LISTING_STEPS, listLinks, (page) => {
    counts.listed += page.seen;
    orphans.push(...page.orphans);
    ended.push(...page.ended);
  });
  counts.orphans = orphans.length;
  counts.ended = ended.length;
  if (ended.length > 0) {
    // Even after an incomplete listing and before the check on the orphans: Gaming names a link
    // as ended for 90 days only, and an opt-out must not wait for another problem's end.
    const held = await step("count-core-gaming-links", async () => ({
      ...NOTHING,
      seen: await withDb((db) => db.$count(userGamingAccount)),
    }));
    if (looksWiped(held.seen, ended.length)) return { outcome: "refused", ...counts };
    for (let start = 0; start < ended.length; start += ENDED_PER_STEP) {
      await step(`end-gaming-links-${start / ENDED_PER_STEP}`, async () => {
        await withDb((db) => endLinks(db, ended.slice(start, start + ENDED_PER_STEP)));
        return NOTHING;
      });
    }
  }
  // Nothing is unlinked before the whole listing passed the guard. Without an answer the
  // rest would fail too, and a doubtful Core must not send its settings.
  if (listing === "unavailable") return { outcome: listing, ...counts };
  if (looksWiped(counts.listed, counts.orphans)) return { outcome: "refused", ...counts };
  if (orphans.length > 0) {
    await step("unlink-gaming-orphans", async () => {
      await withDb((db) =>
        db.execute(sql`insert into gaming_sync_intent (link_id, desired_state)
          select link_id, 'unlinked' from (${orphansOf(orphans)}) as orphan
          on conflict (link_id) do nothing`),
      );
      return NOTHING;
    });
  }
  const settings = await pass(
    "check-gaming-settings",
    MAX_SETTINGS_STEPS,
    checkSettings,
    (page) => {
      counts.checked += page.seen;
      counts.outdated += page.outdated;
      counts.missing += page.missing;
    },
  );
  return { outcome: settings === "complete" ? listing : settings, ...counts };
}
