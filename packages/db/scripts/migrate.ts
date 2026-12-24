import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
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
/** Drizzle's own message is only the statement; why it failed is in the cause. */
const lockTimeoutError = z.object({ cause: z.object({ code: z.literal("55P03") }) });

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
  const folder =
    options.migrationsFolder ??
    fileURLToPath(new URL("../drizzle-pg", new URL(".", import.meta.url)));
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
    log(`Applying Postgres migrations to ${targetLabel(target)}.`);
    await migrate(drizzle(client), { migrationsFolder: folder });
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
