/**
 * Apply the committed D1 migrations through the explicit target binding.
 * Local tests and hosted deployment commands share Drizzle's migration ledger.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Database } from "./index.js";

/** One failed migration file. Its message and cause may hold SQL, so only `tag` is safe to show. */
export class MigrationFailedError extends Error {
  constructor(
    readonly tag: string,
    override readonly cause: unknown,
  ) {
    super("A committed D1 migration failed.");
  }
}

/** The journal tag of each migration `readMigrationFiles` returned, in the same order. */
function migrationTags(migrationsFolder: string): string[] {
  // SAFETY: meta/_journal.json is the committed Drizzle journal; every entry carries a string tag.
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  return journal.entries.map((entry) => entry.tag);
}

/**
 * Applies every migration the target database has not recorded yet.
 *
 * Idempotent: already-applied migrations are skipped by journal timestamp, so running it on
 * a deploy that changed no schema is a no-op.
 *
 * `migrationsFolder` is passed in rather than resolved from this module's own
 * location so the caller owns the deployment artifact's SQL path.
 *
 * Each file is one D1 batch (the largest atomic unit D1 offers) so a failure can
 * name the file that caused it without exposing its SQL or message.
 */
export async function runMigrations(db: Database, migrationsFolder: string): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder });
  const tags = migrationTags(migrationsFolder);
  const binding = db.$client;
  // Drizzle's own ledger, byte for byte, so its reader and other tools agree.
  await binding
    .prepare(
      'CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
    )
    .run();
  const applied = await binding
    .prepare('SELECT created_at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1')
    .first<{ created_at: number | string }>();
  let lastApplied = applied ? Number(applied.created_at) : undefined;
  for (const [index, migration] of migrations.entries()) {
    if (lastApplied !== undefined && lastApplied >= migration.folderMillis) continue;
    try {
      await binding.batch([
        ...migration.sql.map((statement) => binding.prepare(statement)),
        binding
          .prepare('INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)')
          .bind(migration.hash, migration.folderMillis),
      ]);
    } catch (error) {
      throw new MigrationFailedError(tags[index] ?? "unknown", error);
    }
    lastApplied = migration.folderMillis;
  }
}
