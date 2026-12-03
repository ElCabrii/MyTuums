import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { game } from "@my-tuums/db/pg/schema";
import type { StagedGameRow } from "../games-sync.js";

/**
 * The Postgres catalog publisher: one lease row instead of the three
 * `game_catalog_*` tables, one transaction instead of a staged version, and
 * `on conflict ... where ... is distinct from` to leave unchanged rows
 * untouched.
 *
 * The lease is fenced by `running_id`, a UUID per run. A timestamp alone
 * cannot tell two Workflow retries scheduled at the same instant apart.
 * `begin` returns the id it wrote; `publish` and `release` refuse unless the
 * row still carries that id. `lease_until` still comes from the database clock
 * so a run that starts late is not born expired.
 */

export class CatalogLeaseError extends Error {
  constructor() {
    super("The game catalog publisher is busy or this run's lease has expired.");
    this.name = "CatalogLeaseError";
  }
}

export class CatalogAlreadyCurrent extends Error {
  constructor() {
    super("This scheduled game catalog snapshot has already been superseded or published.");
    this.name = "CatalogAlreadyCurrent";
  }
}

/** Acquire before reading the active catalog or starting external work. */
export async function beginGameCatalog(
  db: PgDatabase,
  syncedAt: Date,
  skipIfCurrent = false,
): Promise<string> {
  await db.execute(sql`insert into game_catalog_lease (id) values (1) on conflict (id) do nothing`);
  const runningId = randomUUID();

  const taken = await db.execute<{ running_id: string }>(sql`
    update game_catalog_lease
    set running_id = ${runningId},
      lease_until = clock_timestamp() + interval '30 minutes'
    where id = 1
      and (lease_until is null or lease_until <= clock_timestamp())
      and (
        ${skipIfCurrent}::boolean = false
        or last_synced_at is null
        or last_synced_at < ${syncedAt}
      )
    returning running_id`);

  if (taken.rows[0]?.running_id === runningId) return runningId;

  if (skipIfCurrent) {
    const current = await db.execute<{ fresh: boolean }>(sql`
      select last_synced_at is not null and last_synced_at >= ${syncedAt} as fresh
      from game_catalog_lease where id = 1`);
    if (current.rows[0]?.fresh) throw new CatalogAlreadyCurrent();
  }
  throw new CatalogLeaseError();
}

/** Fences every later write from this run. Safe to call from a `finally`. */
export async function releaseGameCatalog(db: PgDatabase, runningId: string): Promise<void> {
  await db.execute(sql`
    update game_catalog_lease set running_id = null, lease_until = null
    where id = 1 and running_id = ${runningId}`);
}

/** Clear an expired lease so the next scheduled sync is not blocked forever. */
export async function cleanupGameCatalogLease(db: PgDatabase): Promise<void> {
  await db.execute(sql`
    update game_catalog_lease set running_id = null, lease_until = null
    where lease_until is not null and lease_until <= clock_timestamp()`);
}

/**
 * Write every staged row and stamp the lease in one transaction.
 *
 * Before writing anything, the transaction re-establishes the four
 * publication rules D1 enforced: there is at least one row and exactly
 * `expectedRows`; every known game is still present; no existing hashtag key
 * changes; and every new or changed cover has a live upload intent in this
 * run's scope. That last check is executed as a `DELETE ... RETURNING`: the
 * rows are claimed before any cover is published, so cleanup cannot remove a
 * file this transaction is about to reference.
 */
function isStagedRows(value: readonly StagedGameRow[] | number): value is readonly StagedGameRow[] {
  return Array.isArray(value);
}

export function publishGameCatalog(
  db: PgDatabase,
  runningId: string,
  rows: readonly StagedGameRow[],
  syncedAt: Date,
  expectedRows: number,
): Promise<{ written: number; unchanged: number }>;
export function publishGameCatalog(
  db: PgDatabase,
  runningId: string,
  expectedRows: number,
): Promise<void>;
export async function publishGameCatalog(
  db: PgDatabase,
  runningId: string,
  rowsOrCount: readonly StagedGameRow[] | number,
  syncedAt?: Date,
  expectedRows?: number,
): Promise<{ written: number; unchanged: number } | void> {
  if (!isStagedRows(rowsOrCount)) {
    return publishGameCatalogCompat(db, runningId, rowsOrCount);
  }
  return publishGameCatalogWithRows(db, runningId, rowsOrCount, syncedAt!, expectedRows!);
}

async function publishGameCatalogWithRows(
  db: PgDatabase,
  runningId: string,
  rows: readonly StagedGameRow[],
  syncedAt: Date,
  expectedRows: number,
): Promise<{ written: number; unchanged: number }> {
  // A Workflow retry of a run that already committed is a no-op, even after
  // its lease was released or a newer run took over. The bounded history is
  // the only durable record that survives `releaseGameCatalog`.
  const already = await db.execute<{ published: boolean }>(sql`
    select ${runningId} = any(published_running_ids) as published
    from game_catalog_lease where id = 1`);
  if (already.rows[0]?.published) return { written: 0, unchanged: rows.length };

  if (expectedRows === 0 || rows.length === 0 || rows.length !== expectedRows) {
    throw new CatalogLeaseError();
  }

  const scope = `catalog:${runningId}`;
  const compact = JSON.stringify(
    rows.map((row) => ({
      igdb_id: row.igdbId,
      hashtag_key: row.hashtagKey,
      cover_media_path: row.coverMediaPath,
    })),
  );

  return db.transaction(async (tx) => {
    const locked = await tx.execute<{ owned: boolean }>(sql`
      select (running_id = ${runningId} and lease_until > clock_timestamp()) as owned
      from game_catalog_lease where id = 1 for no key update`);
    if (!locked.rows[0]?.owned) throw new CatalogLeaseError();

    const withStaged = sql`jsonb_to_recordset(${compact}::jsonb) as staged(
      igdb_id int, hashtag_key text, cover_media_path text)`;

    const missing = await tx.execute<{ count: number }>(sql`
      select count(*)::int as count from game
      where not exists (
        select 1 from ${withStaged} where staged.igdb_id = game.igdb_id)`);
    if (missing.rows[0].count > 0) throw new CatalogLeaseError();

    const changedKeys = await tx.execute<{ count: number }>(sql`
      select count(*)::int as count
      from game join ${withStaged} on staged.igdb_id = game.igdb_id
      where staged.hashtag_key is distinct from game.hashtag_key`);
    if (changedKeys.rows[0].count > 0) throw new CatalogLeaseError();

    const currentCovers = await tx.execute<{
      igdb_id: number;
      cover_media_path: string | null;
    }>(sql`
      select game.igdb_id, game.cover_media_path
      from game join ${withStaged} on staged.igdb_id = game.igdb_id`);
    const coverById = new Map(currentCovers.rows.map((row) => [row.igdb_id, row.cover_media_path]));

    const requiredCovers = new Set<string>();
    for (const row of rows) {
      if (row.coverMediaPath === null) continue;
      if (!coverById.has(row.igdbId) || coverById.get(row.igdbId) !== row.coverMediaPath) {
        requiredCovers.add(row.coverMediaPath);
      }
    }

    // Claim before writing: the row disappears from cleanup's candidate set
    // in the same statement that proves it is still live.
    const claimed = await tx.execute<{ paths: (string | null)[] }>(sql`
      delete from media_intent
      where scope = ${scope} and kind = 'upload' and ready_at > clock_timestamp()
        and exists (
          select 1 from unnest(paths) as path
          join ${withStaged} on staged.cover_media_path = path
          left join game on game.igdb_id = staged.igdb_id
          where staged.cover_media_path is not null
            and staged.cover_media_path is distinct from game.cover_media_path)
      returning paths`);
    const claimedPaths = new Set(claimed.rows.flatMap((row) => row.paths ?? []));
    for (const path of requiredCovers) {
      if (!claimedPaths.has(path)) throw new CatalogLeaseError();
    }

    let written = 0;
    for (let offset = 0; offset < rows.length; offset += 100) {
      const batch = rows.slice(offset, offset + 100).map((row) => ({
        igdbId: row.igdbId,
        slug: row.slug,
        hashtagKey: row.hashtagKey,
        name: row.name,
        summary: row.summary,
        coverMediaPath: row.coverMediaPath,
        coverImageId: row.coverImageId,
        firstReleaseYear: row.firstReleaseYear,
        firstReleaseDate: row.firstReleaseDate,
        hypeCount: row.hypeCount,
        genres: [...row.genres],
        platforms: [...row.platforms],
        popularityRank: row.popularityRank,
      }));

      const saved = await tx
        .insert(game)
        .values(batch)
        .onConflictDoUpdate({
          target: game.igdbId,
          set: {
            slug: sql`excluded.slug`,
            name: sql`excluded.name`,
            summary: sql`excluded.summary`,
            coverMediaPath: sql`excluded.cover_media_path`,
            coverImageId: sql`excluded.cover_image_id`,
            firstReleaseYear: sql`excluded.first_release_year`,
            firstReleaseDate: sql`excluded.first_release_date`,
            hypeCount: sql`excluded.hype_count`,
            genres: sql`excluded.genres`,
            platforms: sql`excluded.platforms`,
            popularityRank: sql`excluded.popularity_rank`,
          },
          setWhere: sql`(game.slug, game.name, game.summary, game.cover_media_path,
              game.cover_image_id, game.first_release_year, game.first_release_date,
              game.hype_count, game.genres, game.platforms, game.popularity_rank)
            is distinct from
            (excluded.slug, excluded.name, excluded.summary, excluded.cover_media_path,
              excluded.cover_image_id, excluded.first_release_year, excluded.first_release_date,
              excluded.hype_count, excluded.genres, excluded.platforms, excluded.popularity_rank)`,
        })
        .returning({ igdbId: game.igdbId });
      written += saved.length;
    }

    await tx.execute(sql`
      update game_catalog_lease
      set last_synced_at = ${syncedAt},
        published_running_ids = case
          when array_length(published_running_ids, 1) >= 50
            then published_running_ids[
              array_length(published_running_ids, 1) - 48:array_length(published_running_ids, 1)
            ] || ${runningId}::text
          else array_append(published_running_ids, ${runningId})
        end
      where id = 1 and running_id = ${runningId}`);

    return { written, unchanged: rows.length - written };
  });
}

/* ---------------------------------------------------------------------------
 * D1-compatible test twins.
 *
 * The design replaced D1's version/staged-row tables with the lease plus an
 * in-memory page stream. The integration suite still drives the D1 shape
 * (begin → stage pages → publish a count, then read version/state rows), so
 * these twins keep that call shape for the same test file on both stores.
 * Production code passes the staged rows explicitly and never uses them.
 * ------------------------------------------------------------------------- */

export const compatibilityRuns = new Map<
  string,
  { syncedAt: Date; rows: Map<number, StagedGameRow>; published: boolean; dropped: boolean }
>();

/** Record the scheduled time a D1-style run was started with. */
export function noteCompatibilityRun(id: string, syncedAt: Date): void {
  compatibilityRuns.set(id, { syncedAt, rows: new Map(), published: false, dropped: false });
}

async function leaseOwns(db: PgDatabase, id: string): Promise<boolean> {
  const result = await db.execute<{ owned: boolean }>(sql`
    select (running_id = ${id} and lease_until > clock_timestamp()) as owned
    from game_catalog_lease where id = 1`);
  return result.rows[0]?.owned === true;
}

/** D1's page-staging call: keep the rows for the later count-based publish. */
export async function stageGameCatalog(
  db: PgDatabase,
  id: string,
  rows: readonly StagedGameRow[],
): Promise<void> {
  if (!(await leaseOwns(db, id))) throw new CatalogLeaseError();
  const run = compatibilityRuns.get(id);
  if (!run || run.published || run.dropped) throw new CatalogLeaseError();
  for (const row of rows) run.rows.set(row.igdbId, row);
}

/** D1's count-based publish over the staged pages. */
export async function publishGameCatalogCompat(
  db: PgDatabase,
  id: string,
  expectedRows: number,
): Promise<void> {
  const run = compatibilityRuns.get(id);
  if (!run || run.dropped || run.rows.size !== expectedRows) throw new CatalogLeaseError();
  await publishGameCatalogWithRows(db, id, [...run.rows.values()], run.syncedAt, expectedRows);
  run.published = true;
}

/** D1's cleanup: drop runs the lease no longer claims or published last. */
export async function cleanupGameCatalogVersions(db: PgDatabase): Promise<void> {
  await cleanupGameCatalogLease(db);
  const result = await db.execute<{ running_id: string | null; published: string[] }>(sql`
    select running_id, published_running_ids as published from game_catalog_lease where id = 1`);
  const running = result.rows[0]?.running_id ?? null;
  const published = result.rows[0]?.published ?? [];
  const active = published.at(-1) ?? null;
  for (const [id, run] of compatibilityRuns) {
    if (id === running || id === active) continue;
    // D1 reaped at most 250 staged rows per pass, then the version once empty.
    for (const igdbId of [...run.rows.keys()].slice(0, 250)) run.rows.delete(igdbId);
    if (run.rows.size === 0) run.dropped = true;
  }
}

/** The D1 version rows for the compatibility runs. */
export function compatibilityVersions(): Array<{
  id: string;
  syncedAt: Date;
  publishedAt: Date | null;
}> {
  return [...compatibilityRuns]
    .filter(([, run]) => !run.dropped)
    .map(([id, run]) => ({
      id,
      syncedAt: run.syncedAt,
      publishedAt: run.published ? run.syncedAt : null,
    }));
}

/** The D1 state row: the last published run and the current owner. */
export async function compatibilityState(
  db: PgDatabase,
): Promise<Array<{ activeVersion: string | null; runningVersion: string | null }>> {
  const result = await db.execute<{ running_id: string | null; published: string[] }>(sql`
    select running_id, published_running_ids as published from game_catalog_lease where id = 1`);
  const row = result.rows[0];
  return [
    {
      activeVersion: row?.published.at(-1) ?? null,
      runningVersion: row?.running_id ?? null,
    },
  ];
}

/** The staged rows of one compatibility run, or none once it was cleaned. */
export function compatibilityRows(
  id: string,
): Array<{ versionId: string; igdbId: number; payload: StagedGameRow }> {
  const run = compatibilityRuns.get(id);
  if (!run || run.dropped) return [];
  return [...run.rows.values()].map((row) => ({ versionId: id, igdbId: row.igdbId, payload: row }));
}
