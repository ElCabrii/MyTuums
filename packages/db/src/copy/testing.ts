import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { createPgDatabase, createPgPool } from "../index.js";
import { runPgMigrations } from "../migrate.js";
import {
  assertLocalDatabaseUrl,
  assertLocalTestDatabase,
  committedPgMigrationsFolder,
  pgTestAdminUrl,
  pgTestUrl,
  type PgTestDatabase,
} from "../testing/index.js";

/** The committed D1 migration set. */
export const d1MigrationsFolder = fileURLToPath(new URL("../../drizzle-d1", import.meta.url));

/** Apply every committed D1 migration to a plain SQLite database. */
export function applyD1Migrations(database: DatabaseSync): void {
  const files = readdirSync(d1MigrationsFolder)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const migration = readFileSync(join(d1MigrationsFolder, file), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim().length > 0) database.exec(statement);
    }
  }
}

/**
 * A SQLite file shaped exactly like what `wrangler d1 export` restores into,
 * for the copy tool's tests and the API's read-back check. The caller owns the
 * file and closes the returned database.
 */
export function createD1SourceFile(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  applyD1Migrations(database);
  return database;
}

/**
 * PlanetScale's default role: no superuser, but CREATEDB/CREATEROLE, and the
 * predefined read/write/maintain roles. The copy tool must work as this role,
 * which also runs the migrations, so it owns every table.
 */
export const COPY_ROLE = "mytuums_copier";
export const COPY_PASSWORD = "copier_local_only";
const ROLE_LOCK = "mytuums_copy_role";

export function copyTestUrl(database: string): string {
  assertLocalTestDatabase(database);
  const url = new URL(pgTestUrl(database));
  assertLocalDatabaseUrl(url.toString());
  url.username = COPY_ROLE;
  url.password = COPY_PASSWORD;
  return url.toString();
}

async function withAdmin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const connectionString = pgTestAdminUrl();
  assertLocalDatabaseUrl(connectionString);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function ensureCopyRole(client: pg.Client): Promise<void> {
  await client.query("select pg_advisory_lock(hashtext($1))", [ROLE_LOCK]);
  try {
    const { rows } = await client.query("select 1 from pg_roles where rolname = $1", [COPY_ROLE]);
    if (rows.length === 0) {
      await client.query(
        `create role ${COPY_ROLE} nosuperuser createdb createrole inherit login replication bypassrls`,
      );
    }
    await client.query(`alter role ${COPY_ROLE} password '${COPY_PASSWORD}'`);
    await client.query(`grant pg_read_all_data, pg_write_all_data, pg_maintain to ${COPY_ROLE}`);
  } finally {
    await client.query("select pg_advisory_unlock(hashtext($1))", [ROLE_LOCK]);
  }
}

/**
 * A disposable `_test` database owned by {@link COPY_ROLE}, migrated through
 * that same connection. Tables are therefore owned by the role the copy tool
 * runs as, exactly like the migration login PlanetScale gives the app.
 */
export async function createCopierTestDatabase(
  database = `mytuums_copy_${randomUUID().replaceAll("-", "")}_test`,
): Promise<PgTestDatabase> {
  assertLocalTestDatabase(database);
  await withAdmin(async (client) => {
    await ensureCopyRole(client);
    await client.query(`drop database if exists "${database}" with (force)`);
    await client.query(
      `create database "${database}" locale_provider builtin builtin_locale 'C.UTF-8' template template0`,
    );
    await client.query(`alter database "${database}" owner to ${COPY_ROLE}`);
  });

  const pool = createPgPool(copyTestUrl(database));
  try {
    await runPgMigrations(pool, committedPgMigrationsFolder);
  } catch (error) {
    await pool.end();
    await withAdmin(async (client) => {
      await client.query(`drop database if exists "${database}" with (force)`);
    });
    throw error;
  }
  return {
    name: database,
    pool,
    database: createPgDatabase(pool),
    connect: () => pool.connect(),
    async drop() {
      assertLocalTestDatabase(database);
      await pool.end();
      await withAdmin(async (client) => {
        await client.query(`drop database if exists "${database}" with (force)`);
      });
    },
  };
}
