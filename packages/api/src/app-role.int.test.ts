import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, createPgPool, type PgPoolClient } from "@my-tuums/db";
import {
  assertLocalDatabaseUrl,
  committedPgMigrationsFolder,
  createPgTestDatabase,
  pgTestAdminUrl,
  type PgTestDatabase,
} from "@my-tuums/db/testing";
import { applyAppGrants } from "@my-tuums/db/grants";
import { runPgMigrations } from "@my-tuums/db/migrate";
import { eraseDeletedContent } from "./content-retention.js";
import { readMediaReferences } from "./media-intents.js";
import { listPosts } from "./posts.js";
import { listGameFavorites } from "./games.js";

/**
 * The two logins the plan asks for, on local roles shaped like PlanetScale's:
 * no superuser, a migration login that owns every table, and an app login that
 * reads and writes rows only. The app runs real API procedures through its own
 * connection, so a missing grant is a test failure rather than a production 500.
 */
let database: PgTestDatabase;
let migrationPool: ReturnType<typeof createPgPool>;
let migration: PgPoolClient;
let appPool: ReturnType<typeof createPgPool>;
let appDb: ReturnType<typeof createPgDatabase>;
const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
const migrationRole = `mytuums_migrate_${suffix}`;
const appRole = `mytuums_app_${suffix}`;
const password = "local_role_only";
const username = `app_role_${suffix}`;
let userId: string;

function roleUrl(role: string, name: string): string {
  const url = new URL(pgTestAdminUrl());
  url.username = role;
  url.password = password;
  url.pathname = `/${name}`;
  assertLocalDatabaseUrl(url.toString());
  return url.toString();
}

beforeAll(async () => {
  database = await createPgTestDatabase();
  // The migration login is shaped like PlanetScale's default role; the app
  // login must not be able to change roles.
  await database.pool.query(
    `create role ${migrationRole} login password '${password}' nosuperuser createdb createrole inherit`,
  );
  await database.pool.query(
    `create role ${appRole} login password '${password}' nosuperuser nocreatedb nocreaterole inherit`,
  );
  // PlanetScale's migration login builds and owns the schema; the template copy
  // is discarded so the migrations really run as that login.
  await database.pool.query(`alter database "${database.name}" owner to ${migrationRole}`);
  await database.pool.query("drop schema public cascade");
  await database.pool.query("drop schema if exists drizzle cascade");
  await database.pool.query(`create schema public authorization ${migrationRole}`);
  migrationPool = createPgPool(roleUrl(migrationRole, database.name));
  await runPgMigrations(migrationPool, committedPgMigrationsFolder);
  migration = await migrationPool.connect();
  await applyAppGrants(migration, { appRole });
  appPool = createPgPool(roleUrl(appRole, database.name));
  appDb = createPgDatabase(appPool);

  userId = randomUUID();
  await database.pool.query(
    `insert into "user" (id, name, email, email_verified, username)
     values ($1, 'App Role', $2, true, $3)`,
    [userId, `${userId}@example.test`, username],
  );
  await database.pool.query(
    `insert into game (igdb_id, slug, hashtag_key, name)
     values (424242, 'app-role-game', 'approle', 'App Role Game')`,
  );
  await database.pool.query(`insert into post (id, author_id, content) values ($1, $2, 'hello')`, [
    randomUUID(),
    userId,
  ]);
});

afterAll(async () => {
  await appPool?.end();
  migration?.release();
  await migrationPool?.end();
  await database?.drop();
  const admin = createPgPool(pgTestAdminUrl());
  try {
    for (const role of [appRole, migrationRole]) {
      await admin.query(`drop role if exists ${role}`);
    }
  } finally {
    await admin.end();
  }
});

async function refusal(text: string): Promise<string> {
  try {
    await appDb.execute(sql.raw(text));
    return "allowed";
  } catch (error) {
    // SAFETY: drizzle wraps node-postgres errors; the driver code is on the cause.
    const cause = (error as { cause?: { code?: string } }).cause;
    // SAFETY: node-postgres sets `code` to a SQLSTATE string on a rejected query.
    return (error as { code?: string }).code ?? cause?.code ?? "error";
  }
}

describe("the app login can do the API's work", () => {
  it("runs the reads an API request runs", async () => {
    await expect(readMediaReferences(appDb)).resolves.toBeInstanceOf(Array);
    const page = await listPosts(appDb, { viewerId: userId, limit: 10 });
    expect(page.items).toHaveLength(1);
    await expect(listGameFavorites(appDb, { username, viewerId: userId })).resolves.toBeDefined();
  });

  it("runs the copy tool's read-back over every copied-shaped table", async () => {
    for (const table of ["user", "post", "game", "session", "media_intent"]) {
      await expect(
        appDb.execute(sql.raw(`select ctid, * from "${table}" limit 1000`)),
      ).resolves.toBeDefined();
    }
  });

  it("reads, writes rows and runs the search fold", async () => {
    const id = randomUUID();
    await appDb.execute(
      sql`insert into post (id, author_id, content) values (${id}, ${userId}, 'app wrote this')`,
    );
    await appDb.execute(sql`update post set content = 'app changed this' where id = ${id}`);
    const fold = await appDb.execute<{ folded: string }>(
      sql`select public.mytuums_search_fold('École') as folded`,
    );
    expect(fold.rows[0]?.folded).toBe("ecole");
    await appDb.execute(sql`delete from post where id = ${id}`);
  });

  it("runs the erasures, which lock the report table", async () => {
    expect(await eraseDeletedContent(appDb)).toEqual({ erased: 0, hasMore: false });
  });
});

describe("the app login cannot change the database", () => {
  it("cannot create, alter or drop a table", async () => {
    expect(await refusal("create table app_created (id int)")).toBe("42501");
    expect(await refusal('alter table "user" add column app_added int')).toBe("42501");
    expect(await refusal('drop table "user"')).toBe("42501");
  });

  it("cannot truncate or change a role", async () => {
    expect(await refusal('truncate table "user"')).toBe("42501");
    expect(await refusal("create role app_made_role")).toBe("42501");
    expect(await refusal(`alter role ${appRole} createdb`)).toBe("42501");
  });

  it("cannot read or write the migration history", async () => {
    expect(
      await refusal("insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', 1)"),
    ).toBe("42501");
    expect(await refusal("select * from drizzle.__drizzle_migrations")).toBe("42501");
  });

  it("reads the environment marker but cannot write it", async () => {
    await expect(
      appDb.execute(sql`select environment from environment_identity`),
    ).resolves.toBeDefined();
    expect(
      await refusal("insert into environment_identity (id, environment) values (true, 'preview')"),
    ).toBe("42501");
    expect(await refusal("update environment_identity set environment = 'preview'")).toBe("42501");
    expect(await refusal("delete from environment_identity")).toBe("42501");
  });
});

describe("grants stay correct over time", () => {
  it("a second run changes nothing", async () => {
    const snapshot = async () => {
      const { rows } = await migrationPool.query<{ entry: string }>(
        `select 'table ' || table_schema || '.' || table_name || ' ' || privilege_type as entry
           from information_schema.role_table_grants where grantee = $1
         union all
         select 'usage ' || object_schema || '.' || object_name || ' ' || privilege_type
           from information_schema.role_usage_grants where grantee = $1
         union all
         select 'routine ' || routine_schema || '.' || routine_name || ' ' || privilege_type
           from information_schema.role_routine_grants where grantee = $1
         union all
         select 'default ' || coalesce(n.nspname, '-') || ' ' || d.defaclobjtype::text || ' ' ||
           pg_get_userbyid(d.defaclrole) || ' ' || d.defaclacl::text
           from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
         order by 1`,
        [appRole],
      );
      return rows.map((row) => row.entry);
    };
    const before = await snapshot();
    await applyAppGrants(migration, { appRole });
    expect(await snapshot()).toEqual(before);
  });

  it("a table a later migration adds is reachable by the app login", async () => {
    await migration.query("create table public.later_table (id int primary key, note text)");
    await migration.query("insert into public.later_table (id, note) values (1, 'later')");
    await expect(
      appDb.execute(sql`select note from later_table where id = 1`),
    ).resolves.toMatchObject({ rows: [{ note: "later" }] });
    await appDb.execute(sql`insert into later_table (id, note) values (2, 'app')`);
    await appDb.execute(sql`update later_table set note = 'changed' where id = 2`);
    await appDb.execute(sql`delete from later_table where id = 2`);
    await migration.query("drop table public.later_table");
  });
});
