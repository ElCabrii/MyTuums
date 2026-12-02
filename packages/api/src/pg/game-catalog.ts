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
 * The lease is fenced by its own `lease_until` value: `begin` returns the
 * instant it wrote, and `publish` refuses unless the row still carries exactly
 * that value. A takeover writes a new value, so the old publisher's
 * transaction can no longer commit a half-built catalog.
 */

const LEASE_MILLIS = 30 * 60 * 1000;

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
): Promise<Date> {
  await db.execute(sql`insert into game_catalog_lease (id) values (1) on conflict (id) do nothing`);
  const leaseUntil = new Date(syncedAt.getTime() + LEASE_MILLIS);

  const taken = await db.execute<{ lease_until: Date }>(sql`
    update game_catalog_lease
    set lease_until = ${leaseUntil}
    where id = 1
      and (lease_until is null or lease_until <= clock_timestamp())
      and (
        ${skipIfCurrent}::boolean = false
        or last_synced_at is null
        or last_synced_at < ${syncedAt}
      )
    returning lease_until`);

  if (taken.rows.length === 1) return leaseUntil;

  if (skipIfCurrent) {
    const current = await db.execute<{ fresh: boolean }>(sql`
      select last_synced_at is not null and last_synced_at >= ${syncedAt} as fresh
      from game_catalog_lease where id = 1`);
    if (current.rows[0]?.fresh) throw new CatalogAlreadyCurrent();
  }
  throw new CatalogLeaseError();
}

/** Fences every later write from this run. Safe to call from a `finally`. */
export async function releaseGameCatalog(db: PgDatabase, leaseUntil: Date): Promise<void> {
  await db.execute(sql`
    update game_catalog_lease set lease_until = null
    where id = 1 and lease_until = ${leaseUntil}`);
}

/** Clear an expired lease so the next scheduled sync is not blocked forever. */
export async function cleanupGameCatalogLease(db: PgDatabase): Promise<void> {
  await db.execute(sql`
    update game_catalog_lease set lease_until = null
    where lease_until is not null and lease_until <= clock_timestamp()`);
}

/**
 * Write every staged row and stamp the lease in one transaction. Rows whose
 * columns already match are skipped (`is distinct from`); `hashtag_key` is
 * never rewritten, so a key stays sticky. A takeover between `begin` and
 * here fails the whole transaction before anything is written.
 */
export async function publishGameCatalog(
  db: PgDatabase,
  leaseUntil: Date,
  rows: readonly StagedGameRow[],
  syncedAt: Date,
  mediaScope?: string,
): Promise<{ written: number; unchanged: number }> {
  return db.transaction(async (tx) => {
    // The fence is the exact `lease_until` this run wrote. A takeover writes a
    // different value, so this predicate is false and the whole transaction
    // rolls back before any row changes.
    const locked = await tx.execute<{ owned: boolean }>(sql`
      select (lease_until = ${leaseUntil} and lease_until > clock_timestamp()) as owned
      from game_catalog_lease where id = 1 for no key update`);
    if (!locked.rows[0]?.owned) throw new CatalogLeaseError();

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
          // `game.hashtag_key` is deliberately absent: an existing key is sticky.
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

    // Bind the run's completion to the same lease value.
    await tx.execute(sql`
      update game_catalog_lease set last_synced_at = ${syncedAt}
      where id = 1 and lease_until = ${leaseUntil}`);

    if (mediaScope !== undefined) {
      await tx.execute(sql`
        delete from media_intent
        where scope = ${mediaScope} and kind = 'upload'
          and exists (
            select 1 from unnest(paths) as path
            join game on game.cover_media_path = path
          )`);
    }

    return { written, unchanged: rows.length - written };
  });
}
