import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runPgMigrations } from "../migrate.js";
import { applyAppGrants } from "../grants.js";
import { createPgDatabase, createPgPool, type PgDatabase } from "../index.js";

/** The committed Postgres migration set applied to the template database. */
export const committedPgMigrationsFolder = fileURLToPath(
  new URL("../../drizzle-pg", import.meta.url),
);

/**
 * Local-only by default. CI may point `PG_TEST_ADMIN_URL` at a service
 * container, but only on a localhost address — see `assertLocalDatabaseUrl`.
 * The password is the compose file's fixed local value.
 */
const DEFAULT_ADMIN_URL = "postgres://mytuums:mytuums_local_only@127.0.0.1:55432/postgres";
const DEFAULT_POOLER_URL = "postgres://mytuums:mytuums_local_only@127.0.0.1:55433/postgres";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TEST_DATABASE_NAME = /^[a-z0-9_]+_test$/;
const TEMPLATE_LOCK = "mytuums_postgres_template";
/**
 * Worktrees share one local server by default, so the path of each checkout
 * marks its databases: the setup script of one must not drop those of another,
 * whose tests may be running.
 */
const OWN_PREFIX = `mytuums_${createHash("sha256").update(committedPgMigrationsFolder).digest("hex").slice(0, 8)}_`;

export function pgTestAdminUrl(): string {
  return process.env.PG_TEST_ADMIN_URL ?? DEFAULT_ADMIN_URL;
}

/** The same server behind PgBouncer in transaction mode, as production reaches it. */
export function pgTestPoolerUrl(): string {
  return process.env.PG_TEST_POOLER_URL ?? DEFAULT_POOLER_URL;
}

/**
 * The guard every destructive helper goes through: test databases end in
 * `_test`, and only a loopback server may be touched. Both halves are checked
 * before anything is created or dropped.
 */
export function assertLocalTestDatabase(database: string): void {
  if (!TEST_DATABASE_NAME.test(database) || database.length > 63) {
    throw new Error(
      `refusing database "${database}": a test database name must match ${TEST_DATABASE_NAME}`,
    );
  }
}

export function assertLocalDatabaseUrl(connectionString: string): void {
  const { hostname, search } = new URL(connectionString);
  // pg reads `?host=` from the query, so a local-looking URL could reach another server.
  if (!LOCAL_HOSTS.has(hostname) || search !== "") {
    throw new Error(`refusing database host "${hostname}": test databases only run on localhost`);
  }
}

/** A connection string for one guarded test database. */
export function pgTestUrl(database: string): string {
  assertLocalTestDatabase(database);
  const url = new URL(pgTestAdminUrl());
  assertLocalDatabaseUrl(url.toString());
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Where a test database's own pool connects. A suite that sets `PG_TEST_POOLED`
 * goes through PgBouncer; creating, migrating and dropping stay on the server.
 */
function pgTestPoolUrl(database: string): string {
  const url = new URL(pgTestUrl(database));
  if (process.env.PG_TEST_POOLED !== "1") return url.toString();
  assertLocalDatabaseUrl(pgTestPoolerUrl());
  url.host = new URL(pgTestPoolerUrl()).host;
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

/**
 * The template's name carries a hash of the migration set, so a schema change
 * makes a fresh template instead of silently reusing a stale one. Stale
 * templates are dropped by `dropStalePgTestDatabases` (the setup script).
 */
function templateDatabaseName(): string {
  const folder = committedPgMigrationsFolder;
  const hash = createHash("sha256");
  for (const file of readdirSync(folder, { recursive: true }).sort()) {
    const path = join(folder, String(file));
    if (path.endsWith(".sql") || path.endsWith("_journal.json")) {
      hash.update(String(file));
      hash.update(readFileSync(path));
    }
  }
  return `${OWN_PREFIX}template_${hash.digest("hex").slice(0, 12)}_test`;
}

let templateReady: Promise<string> | undefined;

/** Migrate the template exactly once per process, under an advisory lock. */
function ensureTemplate(): Promise<string> {
  templateReady ??= createTemplate();
  return templateReady;
}

async function createTemplate(): Promise<string> {
  const name = templateDatabaseName();
  await withAdmin(async (client) => {
    await client.query("select pg_advisory_lock(hashtext($1))", [TEMPLATE_LOCK]);
    try {
      const existing = await client.query("select 1 from pg_database where datname = $1", [name]);
      if (existing.rowCount === 0) {
        // The design's database shape: C.UTF-8 letter order, builtin provider.
        await client.query(
          `CREATE DATABASE "${name}" LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' TEMPLATE template0`,
        );
        try {
          const pool = createPgPool(pgTestUrl(name));
          try {
            await runPgMigrations(pool, committedPgMigrationsFolder);
          } finally {
            await pool.end();
          }
        } catch (error) {
          // A half-built template must not be found and reused by the next run.
          await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
          throw error;
        }
      }
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [TEMPLATE_LOCK]);
    }
  });
  return name;
}

export interface PgTestDatabase {
  name: string;
  pool: pg.Pool;
  database: PgDatabase;
  /** A second real backend connection, for the two-writer tests. */
  connect(): Promise<pg.PoolClient>;
  /** Idempotent; refuses an unguarded name or host first. */
  drop(): Promise<void>;
}

/**
 * A disposable database copied from the migrated template. One per test file:
 * create at the top, `drop()` in `finally`. Two or more real connections are
 * possible through the pool, so "two writers at once" tests can run.
 */
export async function createPgTestDatabase(
  database = `${OWN_PREFIX}${randomUUID().replaceAll("-", "")}_test`,
): Promise<PgTestDatabase> {
  assertLocalTestDatabase(database);
  const template = await ensureTemplate();
  await withAdmin(async (client) => {
    await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await client.query(
      `CREATE DATABASE "${database}" LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' TEMPLATE "${template}"`,
    );
  });

  const pool = createPgPool(pgTestPoolUrl(database));
  return {
    name: database,
    pool,
    database: createPgDatabase(pool),
    connect: () => pool.connect(),
    async drop() {
      assertLocalTestDatabase(database);
      await pool.end();
      await withAdmin(async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      });
    },
  };
}

const APP_ROLE_PASSWORD = "mytuums_local_app_role_only";

export interface PgAppRole {
  role: string;
  /** A direct connection as the app login, for hosted-mode tests. */
  url: string;
  /** Drop after every pool using the role is closed. */
  drop(): Promise<void>;
}

/**
 * A local app login carrying the production grants. Hosted-mode tests connect
 * through it so a missing grant fails the suite instead of production. The
 * role name is unique per run; the database owner creates it and
 * `applyAppGrants` records the grants. Drop it after the app pools close.
 */
export async function createPgAppRole(database: PgTestDatabase): Promise<PgAppRole> {
  const role = `mytuums_app_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const url = new URL(pgTestUrl(database.name));
  assertLocalDatabaseUrl(url.toString());
  url.username = role;
  url.password = APP_ROLE_PASSWORD;
  const client = await database.pool.connect();
  try {
    await client.query(
      `create role ${role} login password '${APP_ROLE_PASSWORD}' nosuperuser nocreatedb nocreaterole inherit`,
    );
    await applyAppGrants(client, { appRole: role });
  } finally {
    client.release();
  }
  return {
    role,
    url: url.toString(),
    async drop() {
      const admin = new pg.Client({ connectionString: pgTestAdminUrl() });
      await admin.connect();
      try {
        await admin.query(`drop role if exists ${role}`);
      } finally {
        await admin.end();
      }
    },
  };
}

/**
 * Drops every disposable database this checkout owns: per-file copies and the
 * migration templates. Setup-only — it must not run while this checkout's tests
 * are using them. The localhost and `_test` guards still apply.
 */
export async function dropStalePgTestDatabases(prefix = OWN_PREFIX): Promise<void> {
  await withAdmin(async (client) => {
    const { rows } = await client.query<{ datname: string }>(
      "select datname from pg_database where starts_with(datname, $1) and datname like '%\\_test'",
      [prefix],
    );
    for (const { datname } of rows) {
      assertLocalTestDatabase(datname);
      await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }
  });
}
