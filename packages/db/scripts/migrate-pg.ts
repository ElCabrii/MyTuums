import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import {
  confirmTargetWrite,
  resolvePgTarget,
  targetLabel,
  PgTargetError,
  type PgTarget,
} from "./pg-target.js";
import { ask } from "./pg-confirm.js";

const MIGRATION_LOCK = "mytuums_pg_migrate";

/**
 * Apply every committed Postgres migration once. A session advisory lock on a
 * direct connection makes two runs serialize; the ledger means the second
 * finds nothing pending. The first error aborts and closes the client.
 */
export async function runPgMigrate(
  options: {
    target?: PgTarget;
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
      "Migrations need a direct connection; a Hyperdrive or pooled address cannot hold a session lock.",
    );
  }
  await confirmTargetWrite(target, options.confirm ?? ask);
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
    log(`Applying Postgres migrations to ${targetLabel(target)}.`);
    await migrate(drizzle(client), { migrationsFolder: folder });
    log("Postgres migrations up to date.");
  } finally {
    await client.query("select pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK]).catch(() => {});
    await client.end().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await runPgMigrate();
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Postgres migration failed. The target, ledger and the first migration error must be checked before retrying.",
    );
    process.exitCode = 1;
  }
}
