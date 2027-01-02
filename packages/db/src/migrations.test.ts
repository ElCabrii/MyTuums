import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { count } from "drizzle-orm";
import { post } from "./schema/index.js";
import {
  assertLocalDatabaseUrl,
  assertLocalTestDatabase,
  committedPgMigrationsFolder,
  createPgTestDatabase,
  type PgTestDatabase,
} from "./testing/index.js";
import { runPgMigrations } from "./migrate.js";
import { insertPost, insertUser } from "./test-support.js";

let db: PgTestDatabase;
before(async () => {
  db = await createPgTestDatabase();
});
after(async () => {
  await db.drop();
});

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

const tableCount = async () =>
  Number(
    (
      await db.pool.query<{ count: string }>(
        "select count(*) from pg_tables where schemaname = 'public' and tablename <> '__drizzle_migrations'",
      )
    ).rows[0].count,
  );

void test("the committed migrations apply to an empty database", async () => {
  await db.pool.query("drop schema if exists drizzle cascade");
  await db.pool.query("drop schema public cascade");
  await db.pool.query("create schema public");

  await runPgMigrations(db.pool, committedPgMigrationsFolder);

  assert.equal(await tableCount(), 46);
  const triggerCount = await db.pool.query<{ count: string }>(
    "select count(*) from pg_trigger where not tgisinternal",
  );
  assert.equal(Number(triggerCount.rows[0].count), 27);
});

void test("a second migration run changes nothing", async () => {
  const before = await db.pool.query<{ count: string }>(
    "select count(*) from drizzle.__drizzle_migrations",
  );
  const tablesBefore = await db.pool.query<{
    table_name: string;
    column_name: string;
    data_type: string;
  }>(
    "select table_name, column_name, data_type from information_schema.columns where table_schema = 'public' order by 1, 2",
  );

  await runPgMigrations(db.pool, committedPgMigrationsFolder);
  await runPgMigrations(db.pool, committedPgMigrationsFolder);

  const afterRun = await db.pool.query<{ count: string }>(
    "select count(*) from drizzle.__drizzle_migrations",
  );
  const tablesAfter = await db.pool.query<{
    table_name: string;
    column_name: string;
    data_type: string;
  }>(
    "select table_name, column_name, data_type from information_schema.columns where table_schema = 'public' order by 1, 2",
  );
  assert.equal(before.rows[0].count, afterRun.rows[0].count);
  assert.deepEqual(tablesAfter.rows, tablesBefore.rows);
});

void test("drizzle-kit generate finds no difference from the committed migrations", () => {
  const migrationsFolder = `${packageRoot}/drizzle-pg`;
  const before = readdirSync(migrationsFolder, { recursive: true }).sort();

  const output = execFileSync(
    "pnpm",
    ["exec", "drizzle-kit", "generate", "--config", "drizzle.config.ts"],
    { cwd: packageRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  assert.match(output, /No schema changes/);
  assert.deepEqual(readdirSync(migrationsFolder, { recursive: true }).sort(), before);
});

void test("the database uses the builtin C.UTF-8 locale", async () => {
  const { rows } = await db.pool.query<{ datlocprovider: string; datlocale: string }>(
    "select datlocprovider, datlocale from pg_database where datname = current_database()",
  );
  assert.equal(rows[0].datlocprovider, "b");
  assert.equal(rows[0].datlocale, "C.UTF-8");
  assert.equal(
    (await db.pool.query<{ sorted: boolean }>("select 'B' < 'a' as sorted")).rows[0].sorted,
    true,
  );
});

void test("the unaccent extension is installed and folds accents", async () => {
  const { rows } = await db.pool.query<{ extname: string }>(
    "select extname from pg_extension where extname = 'unaccent'",
  );
  assert.deepEqual(rows, [{ extname: "unaccent" }]);
  assert.equal(
    (await db.pool.query<{ folded: string }>("select unaccent('café') as folded")).rows[0].folded,
    "cafe",
  );
});

void test("two real connections are possible at once", async () => {
  const one = await db.connect();
  const two = await db.connect();
  try {
    const [a, b] = await Promise.all([
      one.query<{ pid: number }>("select pg_backend_pid() as pid"),
      two.query<{ pid: number }>("select pg_backend_pid() as pid"),
    ]);
    assert.notEqual(a.rows[0].pid, b.rows[0].pid);
  } finally {
    one.release();
    two.release();
  }
});

void test("destructive helpers refuse a non-test name or a non-localhost host", async () => {
  assert.doesNotThrow(() => assertLocalTestDatabase("mytuums_abc_test"));
  assert.throws(() => assertLocalTestDatabase("mytuums_abc"));
  assert.throws(() => assertLocalTestDatabase("postgres"));
  assert.throws(() => assertLocalTestDatabase("Mytuums_test"));
  assert.throws(() => assertLocalTestDatabase("mytuums_test;drop"));
  assert.doesNotThrow(() => assertLocalDatabaseUrl("postgres://u:p@localhost:55432/db"));
  assert.doesNotThrow(() => assertLocalDatabaseUrl("postgres://u:p@127.0.0.1:55432/db"));
  assert.doesNotThrow(() => assertLocalDatabaseUrl("postgres://u:p@[::1]:55432/db"));
  assert.throws(() => assertLocalDatabaseUrl("postgres://u:p@db.example.com:5432/db"));
  await assert.rejects(() => createPgTestDatabase("mytuums_not_a_test_db"));
});

void test("a NUL character is refused with PostgreSQL's 22021", async () => {
  const userId = await insertUser(db.pool);
  await assert.rejects(
    () =>
      db.pool.query("insert into post (id, author_id, content) values ($1, $2, $3)", [
        "nul-post",
        userId,
        "before\u0000after",
      ]),
    (error: { code?: string }) => error.code === "22021",
  );
});

void test("milliseconds survive the round trip and microseconds round to them", async () => {
  const userId = await insertUser(db.pool);
  const createdAt = new Date("2026-01-02T03:04:05.678Z");
  const id = await insertPost(db.pool, { authorId: userId, createdAt });

  const { rows } = await db.pool.query<{ created_at: Date }>(
    "select created_at from post where id = $1",
    [id],
  );
  assert.equal(rows[0].created_at.getTime(), createdAt.getTime());

  const rounded = await db.pool.query<{ t: Date }>(
    "select '2026-01-02 03:04:05.6789+00'::timestamptz(3) as t",
  );
  assert.equal(rounded.rows[0].t.toISOString(), "2026-01-02T03:04:05.679Z");
});

void test("counts come back as JavaScript numbers, through pg and drizzle alike", async () => {
  const userId = await insertUser(db.pool);
  await insertPost(db.pool, { authorId: userId });
  await insertPost(db.pool, { authorId: userId });

  // Number.isFinite is false for node-postgres's default bigint-as-string.
  const raw = await db.pool.query<{ total: number }>("select count(*) as total from post");
  assert.ok(Number.isFinite(raw.rows[0].total), "count(*) must arrive as a number");

  const [drizzleCount] = await db.database.select({ total: count() }).from(post);
  assert.ok(Number.isFinite(drizzleCount.total), "drizzle count() must arrive as a number");
  assert.ok(drizzleCount.total >= 2);
});

void test("0015 clears provider tokens and provider pictures, and keeps everything else", async () => {
  const uploaded = "/media/avatars/a/b.webp";
  const provider = await insertUser(db.pool, {
    image: "https://lh3.googleusercontent.com/a/abc",
    bannerImage: "https://cdn.example.test/banner.png",
  });
  const member = await insertUser(db.pool, { image: uploaded, bannerImage: uploaded });
  await db.pool.query(
    `insert into account (id, account_id, provider_id, user_id, scope, password, updated_at,
       access_token, refresh_token, id_token, access_token_expires_at, refresh_token_expires_at)
     values ('with-tokens', 'g1', 'google', $1, 'openid', null, now(), 'a', 'r', 'i', now(), now()),
            ('password', 'c1', 'credential', $2, null, 'hash', now(), null, null, null, null, null)`,
    [provider, member],
  );

  const file = `${committedPgMigrationsFolder}/0015_drop_provider_tokens_and_pictures.sql`;
  await db.pool.query(readFileSync(file, "utf8"));

  const users = await db.pool.query<{ id: string; image: string; banner_image: string }>(
    'select id, image, banner_image from "user" where id in ($1, $2)',
    [provider, member],
  );
  assert.deepEqual(
    new Map(users.rows.map((row) => [row.id, [row.image, row.banner_image]])),
    new Map([
      [provider, [null, null]],
      [member, [uploaded, uploaded]],
    ]),
  );
  const accounts = await db.pool.query(
    `select id, account_id, scope, password, num_nonnulls(access_token, refresh_token, id_token,
       access_token_expires_at, refresh_token_expires_at) as kept from account order by id desc`,
  );
  assert.deepEqual(accounts.rows, [
    { id: "with-tokens", account_id: "g1", scope: "openid", password: null, kept: 0 },
    { id: "password", account_id: "c1", scope: null, password: "hash", kept: 0 },
  ]);
});
