import pg from "pg";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertToolTarget,
  confirmTargetWrite,
  isPgToolEnvironment,
  readPgEnvironments,
  resolvePgTarget,
  targetConfirmation,
  targetLabel,
  PgTargetError,
  type PgTarget,
  type PgToolEnvironment,
} from "./target.js";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ask } from "./confirm.js";

const MIGRATION_LOCK = "mytuums_pg_migrate";
const LOCK_TIMEOUT = "10s";
const committedMigrations = fileURLToPath(new URL("../drizzle-pg", import.meta.url));
const journalSchema = z.object({ entries: z.array(z.object({ tag: z.string() })) });
/** Drizzle's own message is only the statement; why it failed is in the cause. */
const lockTimeoutError = z.object({ cause: z.object({ code: z.literal("55P03") }) });

/**
 * Drizzle runs only the migrations dated after the newest one that this database has recorded. It
 * skips an older one that never ran, as a merge can leave it, and one that was changed after it
 * ran, both without an error, so they are refused here. Only reads.
 */
export async function assertMigrationHistory(
  client: pg.Client,
  migrationsFolder = committedMigrations,
): Promise<void> {
  const ledger = await client.query<{ exists: boolean }>(
    "select to_regclass('drizzle.__drizzle_migrations') is not null as exists",
  );
  if (!ledger.rows[0]?.exists) return;
  // `created_at` is the date in the journal, and not the time it ran.
  const { rows } = await client.query<{ created_at: string; hash: string }>(
    "select created_at, hash from drizzle.__drizzle_migrations",
  );
  const recorded = new Map(rows.map((row) => [Number(row.created_at), row.hash]));
  const newest = Math.max(...recorded.keys());

  // Drizzle's own reader gives the hashes it records, in the order of the journal, but no names.
  const files = readMigrationFiles({ migrationsFolder });
  const { entries } = journalSchema.parse(
    JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")),
  );
  const names = (matches: (file: MigrationMeta) => boolean) =>
    entries.flatMap(({ tag }, index) => (matches(files[index]) ? tag : [])).join(", ");

  const skipped = names(({ folderMillis: date }) => date < newest && !recorded.has(date));
  if (skipped) {
    throw new PgTargetError(
      `Drizzle would skip ${skipped}: this database already has a newer migration. ` +
        "Delete what it would skip, then run pnpm db:generate again. " +
        "If another environment already ran it, keep it and repair this database instead.",
    );
  }
  const changed = names(({ folderMillis: date, hash }) => (recorded.get(date) ?? hash) !== hash);
  if (changed) {
    throw new PgTargetError(
      `This database ran another version of ${changed}, and Drizzle would not run the new one. ` +
        "Restore the version it ran and put the change in a new migration. " +
        "If another environment already ran the new one, keep it and repair this database instead.",
    );
  }
}

/**
 * Apply every committed Postgres migration once. A session advisory lock on a
 * direct connection makes two runs serialize; the ledger means the second
 * finds nothing pending. The first error aborts and closes the client.
 */
export async function runPgMigrate(
  options: {
    target?: PgTarget;
    /** Which recorded environment the target must belong to. */
    environment?: PgToolEnvironment;
    confirm?: (question: string) => Promise<string>;
    migrationsFolder?: string;
    log?: (line: string) => void;
  } = {},
): Promise<void> {
  const target =
    options.target ??
    resolvePgTarget({
      DATABASE_URL: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
    });
  if (!target.direct) {
    throw new PgTargetError(
      "Migrations need a direct connection; a pooled address cannot hold a session lock.",
    );
  }
  if (!options.environment) {
    throw new PgTargetError(
      "Pass --environment=preview|production|development|test so the target can be checked.",
    );
  }
  const record = assertToolTarget(options.environment, target, readPgEnvironments());
  await confirmTargetWrite(
    target,
    options.confirm ?? ask,
    targetConfirmation(options.environment, target, record),
  );
  const migrationsFolder = options.migrationsFolder ?? committedMigrations;
  const log = options.log ?? console.log;
  const client = new pg.Client({
    connectionString: target.url,
    application_name: "mytuums-migrate",
  });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK]);
    // Every later query on a table waits behind a blocked DDL statement, so it gives up and rolls
    // back. Only from here on: the limit would also end the wait for another run above.
    await client.query(`set lock_timeout = '${LOCK_TIMEOUT}'`);
    await assertMigrationHistory(client, migrationsFolder);
    log(`Applying Postgres migrations to ${targetLabel(target)}.`);
    await migrate(drizzle(client), { migrationsFolder });
    log("Postgres migrations up to date.");
  } catch (error) {
    if (!lockTimeoutError.safeParse(error).success) throw error;
    throw new PgTargetError(
      `A migration waited ${LOCK_TIMEOUT} for a table of ${targetLabel(target)} that another query ` +
        "is using. No migration was applied; run it again later.",
      { cause: error },
    );
  } finally {
    await client.query("select pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK]).catch(() => {});
    await client.end().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { values } = parseArgs({ options: { environment: { type: "string" } } });
    if (!isPgToolEnvironment(values.environment)) {
      throw new PgTargetError(
        "Pass --environment=preview|production|development|test; the target is never guessed.",
      );
    }
    await runPgMigrate({ environment: values.environment });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Postgres migration failed. The target, ledger and the first migration error must be checked before retrying.",
    );
    process.exitCode = 1;
  }
}
