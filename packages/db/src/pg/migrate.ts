import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

/**
 * Applies every committed Postgres migration the target has not recorded yet,
 * through Drizzle's own `drizzle.__drizzle_migrations` ledger.
 *
 * `migrationsFolder` is passed in rather than resolved here so the caller owns
 * the deployment artifact's SQL path, exactly like ./migrate.ts on the D1 side.
 */
export async function runPgMigrations(pool: pg.Pool, migrationsFolder: string): Promise<void> {
  await migrate(drizzle(pool), { migrationsFolder });
}
