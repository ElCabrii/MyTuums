import { and, asc, gt, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { game, gameSummaryTranslation } from "@my-tuums/db/pg/schema";
import type { LocalePreference } from "@my-tuums/auth/rules";
import { z } from "zod";
import { GAME_SUMMARY_MAX_LENGTH } from "../constants.js";
import { stripNul } from "./sql.js";

/** Both the read and the pending scan require an exact match to the English source. */
function currentTranslation(locale: LocalePreference) {
  return sql`(select ${gameSummaryTranslation.summary} from ${gameSummaryTranslation}
    where ${gameSummaryTranslation.gameId} = ${game.igdbId}
      and ${gameSummaryTranslation.locale} = ${locale}
      and ${gameSummaryTranslation.sourceSummary} = ${game.summary})`;
}

export function localizedGameSummary(locale: LocalePreference) {
  return locale === "en"
    ? game.summary
    : sql<string | null>`coalesce(${currentTranslation(locale)}, ${game.summary})`;
}

const translatedSummary = z
  .string()
  .trim()
  .min(1)
  .max(GAME_SUMMARY_MAX_LENGTH * 4);
const BATCH_SIZE = 25;

/**
 * The pg port of `../game-translations.ts`. The provider call stays outside
 * any transaction; the guarded insert re-checks the English source so a late
 * result cannot replace a newer translation.
 */
export async function translateGameSummaries({
  db,
  translate,
  afterGameId,
}: {
  db: PgDatabase;
  translate: (text: string) => Promise<string>;
  afterGameId: number;
}) {
  const candidates = await db
    .select({ id: game.igdbId, summary: game.summary })
    .from(game)
    .where(
      and(
        gt(game.igdbId, afterGameId),
        sql`length(trim(${game.summary})) > 0`,
        sql`${currentTranslation("fr")} is null`,
      ),
    )
    .orderBy(asc(game.igdbId))
    .limit(BATCH_SIZE + 1);

  const page = candidates.slice(0, BATCH_SIZE);
  let translated = 0;
  let failed = 0;
  for (const candidate of page) {
    if (candidate.summary === null) continue;
    let summary: string;
    try {
      summary = stripNul(translatedSummary.parse(await translate(candidate.summary)));
    } catch {
      failed += 1;
      continue;
    }

    // The provider call can outlive a catalog refresh, so the write re-checks
    // the English source in its own statement.
    const saved = await db.execute(sql`
      insert into game_summary_translation (game_id, locale, source_summary, summary)
      select ${candidate.id}, 'fr', ${candidate.summary}, ${summary}
      from game where igdb_id = ${candidate.id} and summary = ${candidate.summary}
      on conflict (game_id, locale) do update
        set source_summary = excluded.source_summary, summary = excluded.summary
      returning game_id`);
    translated += saved.rows.length;
  }

  return {
    translated,
    failed,
    afterGameId: page.at(-1)?.id ?? afterGameId,
    hasMore: candidates.length > BATCH_SIZE,
  };
}
