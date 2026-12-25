import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { createPgDatabase, createPgPool, type PgDatabase } from "./index.js";
import {
  createPgTestDatabase,
  pgTestAdminUrl,
  pgTestUrl,
  type PgTestDatabase,
} from "./testing/index.js";
import { runPgMigrate } from "../scripts/migrate.js";
import { resolvePgTarget, PgTargetError, readPgEnvironments } from "../scripts/target.js";
import { runAdminCommand } from "../scripts/admin.js";
import { runPgGrant } from "../scripts/grant.js";
import { rehearseRecoveryPg } from "../scripts/rehearse-recovery.js";
import { promoteUserPg } from "./promote.js";
import { grantFounderBadgePg } from "./grant-founder-badge.js";

/** Tools against real local Postgres: success, refusal, missing account, rerun and two at once. */

let database: PgTestDatabase;
let db: PgDatabase;
const folder = fileURLToPath(new URL("../drizzle-pg", import.meta.url));

before(async () => {
  database = await createPgTestDatabase();
  db = createPgDatabase(database.pool);
});
after(async () => {
  await database.drop();
});
beforeEach(async () => {
  await database.pool.query('truncate table "user" restart identity cascade');
});

async function insertUser(id: string, username: string, role = "user") {
  await database.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $2, $3)`,
    [id, username, role],
  );
}

const localTarget = (name: string) => ({
  url: pgTestUrl(name),
  host: "127.0.0.1",
  database: name,
  direct: true,
});
const confirmHost = (host: string) => () => Promise.resolve(host);

void test("a target cannot hide another server in its address", async () => {
  for (const hidden of [
    "host=other.example",
    "hostaddr=10.0.0.1",
    "port=6000",
    "user=root",
    "x=1",
  ]) {
    const url = `postgres://u:p@localhost/test?${hidden}`;
    assert.throws(() => resolvePgTarget({ DATABASE_URL: url }), PgTargetError, hidden);
    await assert.rejects(
      rehearseRecoveryPg({ adminUrl: url, confirm: confirmHost("localhost") }),
      PgTargetError,
      hidden,
    );
  }
  const safe = resolvePgTarget({ DATABASE_URL: "postgres://u:p@h.example/d?sslmode=verify-full" });
  assert.equal(safe.direct, true);
  const pooled = resolvePgTarget({ DATABASE_URL: "postgres://u:p@h.example:6432/d" });
  assert.equal(pooled.direct, false);
});

void test("a target comes only from DATABASE_URL and is never guessed", () => {
  assert.throws(() => resolvePgTarget({}), PgTargetError);
  assert.throws(() => resolvePgTarget({ DATABASE_URL: "mysql://u:p@h/d" }), PgTargetError);
  const target = resolvePgTarget({ DATABASE_URL: "postgres://u:p@db.example/test" });
  assert.deepEqual(
    { host: target.host, database: target.database, direct: target.direct },
    {
      host: "db.example",
      database: "test",
      direct: true,
    },
  );
  assert.equal(
    resolvePgTarget({ DATABASE_URL: "postgres://u:p@db.hyperdrive.test/test?pgbouncer=true" })
      .direct,
    false,
  );
});

void test("a write refuses a mismatched confirmation", async () => {
  const target = localTarget(database.name);
  await assert.rejects(
    runAdminCommand({
      command: "promote",
      username: "nobody",
      role: "admin",
      environment: "test",
      target,
      confirm: confirmHost("other"),
    }),
    PgTargetError,
  );
});

void test("migrations refuse a pooled address", async () => {
  await assert.rejects(
    runPgMigrate({
      target: { ...localTarget(database.name), direct: false },
      environment: "test",
      confirm: confirmHost("127.0.0.1"),
      migrationsFolder: folder,
    }),
    PgTargetError,
  );
});

void test("grants refuse a pooled address or a mismatched confirmation", async () => {
  await assert.rejects(
    runPgGrant({
      target: { ...localTarget(database.name), direct: false },
      appRole: "mytuums_app",
      environment: "test",
      confirm: confirmHost("127.0.0.1"),
    }),
    PgTargetError,
  );
  await assert.rejects(
    runPgGrant({
      target: localTarget(database.name),
      appRole: "mytuums_app",
      environment: "test",
      confirm: confirmHost("other"),
    }),
    PgTargetError,
  );
});

void test("migrations apply every file once, twice, and two runs at once", async () => {
  const name = `mytuums_tools_${crypto.randomUUID().replaceAll("-", "")}_test`;
  const admin = new pg.Client({ connectionString: pgTestAdminUrl() });
  await admin.connect();
  try {
    await admin.query(
      `CREATE DATABASE "${name}" LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' TEMPLATE template0`,
    );
  } finally {
    await admin.end();
  }
  const target = localTarget(name);
  try {
    await runPgMigrate({
      target,
      environment: "test",
      confirm: confirmHost(target.host),
      migrationsFolder: folder,
    });
    const pool = createPgPool(target.url);
    try {
      const first = await pool.query<{ n: number }>(
        "select count(*)::int as n from drizzle.__drizzle_migrations",
      );
      assert.ok(first.rows[0].n > 0);
      await runPgMigrate({
        target,
        environment: "test",
        confirm: confirmHost(target.host),
        migrationsFolder: folder,
      });
      const second = await pool.query<{ n: number }>(
        "select count(*)::int as n from drizzle.__drizzle_migrations",
      );
      assert.equal(second.rows[0].n, first.rows[0].n);
      await Promise.all([
        runPgMigrate({
          target,
          environment: "test",
          confirm: confirmHost(target.host),
          migrationsFolder: folder,
        }),
        runPgMigrate({
          target,
          environment: "test",
          confirm: confirmHost(target.host),
          migrationsFolder: folder,
        }),
      ]);
      const third = await pool.query<{ n: number }>(
        "select count(*)::int as n from drizzle.__drizzle_migrations",
      );
      assert.equal(third.rows[0].n, first.rows[0].n);
    } finally {
      await pool.end();
    }
  } finally {
    const cleanup = new pg.Client({ connectionString: pgTestAdminUrl() });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await cleanup.end();
  }
});

// Wave 11A: Drizzle skips both without an error. 0013 had already been rewritten under its own date.
void test("a migration dated too early, or changed after it ran, is refused before any runs", async () => {
  const live = await createPgTestDatabase();
  const migrationsFolder = mkdtempSync(join(tmpdir(), "mytuums-migrations-"));
  mkdirSync(join(migrationsFolder, "meta"));
  /** Commits these migrations, each a day of 2100 and the table it creates, and runs them. */
  const migrate = (...migrations: [day: number, table: string][]) => {
    for (const [, table] of migrations) {
      writeFileSync(join(migrationsFolder, `${table}.sql`), `create table ${table} ()`);
    }
    const entries = migrations.map(([day, tag]) => ({ when: Date.UTC(2100, 0, day), tag }));
    writeFileSync(join(migrationsFolder, "meta/_journal.json"), JSON.stringify({ entries }));
    return runPgMigrate({
      target: localTarget(live.name),
      environment: "test",
      confirm: confirmHost("127.0.0.1"),
      migrationsFolder,
      log: () => {},
    });
  };
  const tables = async () => {
    const { rows } = await live.pool.query<{ relname: string }>(
      "select relname from pg_class where relname like 'step\\_%' order by 1",
    );
    return rows.map((row) => row.relname);
  };
  try {
    await migrate([1, "step_1"], [3, "step_3"]);
    assert.deepEqual(await tables(), ["step_1", "step_3"]);

    // A merge brings one that is older than what is live, and one that is newer.
    await assert.rejects(
      migrate([1, "step_1"], [2, "step_2"], [3, "step_3"], [4, "step_4"]),
      /skip step_2: .*If another environment already ran it, keep it and repair this database/,
    );
    await assert.rejects(
      migrate([1, "step_1"], [3, "step_3_rewritten"], [4, "step_4"]),
      /another version of step_3_rewritten, .*repair this database/,
    );
    assert.deepEqual(await tables(), ["step_1", "step_3"]);

    // An older release after a newer one knows less than the database, which is fine.
    await migrate([1, "step_1"]);
    await migrate([1, "step_1"], [3, "step_3"], [4, "step_4"]);
    assert.deepEqual(await tables(), ["step_1", "step_3", "step_4"]);
  } finally {
    rmSync(migrationsFolder, { recursive: true });
    await live.drop();
  }
});

void test("promote succeeds, refuses a missing account and a second bootstrap", async () => {
  await insertUser("u1", "first");
  await assert.rejects(promoteUserPg(db, "missing", "admin"), /No user/);
  assert.match(await promoteUserPg(db, "first", "admin"), /is now admin/);
  await insertUser("u2", "second");
  await assert.rejects(promoteUserPg(db, "second", "admin"), /Bootstrap is complete/);
  await assert.rejects(promoteUserPg(db, "first", "owner"), /Unknown role/);
});

void test("two bootstrap promotions at once appoint exactly one admin", async () => {
  await insertUser("a", "alpha");
  await insertUser("b", "beta");
  const results = await Promise.allSettled([
    promoteUserPg(db, "alpha", "admin"),
    promoteUserPg(db, "beta", "admin"),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const admins = await database.pool.query<{ n: number }>(
    "select count(*)::int as n from \"user\" where role = 'admin'",
  );
  assert.equal(admins.rows[0].n, 1);
});

void test("recovery rehearsal copies every table, reruns migrations and exercises triggers", async () => {
  const summary = await rehearseRecoveryPg({
    adminUrl: pgTestAdminUrl(),
    confirm: confirmHost("127.0.0.1"),
    log: () => {},
  });
  assert.equal(summary.status, "passed");
  assert.ok(summary.tables > 20);
  assert.ok(summary.rows > 0);
});

void test("founder grants once, refuses missing/already/spent, and two at once never make four", async () => {
  await insertUser("f1", "founder1");
  await insertUser("f2", "founder2");
  await insertUser("f3", "founder3");
  await insertUser("f4", "founder4");
  await grantFounderBadgePg(db, "founder1");
  await grantFounderBadgePg(db, "founder2");
  await assert.rejects(grantFounderBadgePg(db, "founder1"), /already carries/);
  await assert.rejects(grantFounderBadgePg(db, "missing"), /No user/);
  await grantFounderBadgePg(db, "founder3");
  await assert.rejects(grantFounderBadgePg(db, "founder4"), /All 3/);

  // Two fresh accounts race for the single remaining slot.
  await database.pool.query('truncate table "user" restart identity cascade');
  for (const id of ["h1", "h2", "h3"]) await insertUser(id, id);
  await database.pool.query(
    `insert into user_badge (user_id, badge) values ('h1','founder'), ('h2','founder')`,
  );
  await insertUser("h4", "h4");
  const racing = await Promise.allSettled([
    grantFounderBadgePg(db, "h3"),
    grantFounderBadgePg(db, "h4"),
  ]);
  assert.equal(racing.filter((result) => result.status === "fulfilled").length, 1);
  const count = await database.pool.query<{ n: number }>(
    "select count(*)::int as n from user_badge where badge = 'founder'",
  );
  assert.equal(count.rows[0].n, 3);
});

// Preview and production share a host; only the branch id in the login differs.
const environments = readPgEnvironments();
const hostedTarget = (environment: "preview" | "production", branch: string) => ({
  url: `postgres://postgres.${branch}:do-not-print@${environments[environment].host}/postgres?sslmode=require`,
  host: environments[environment].host,
  database: "postgres",
  direct: true,
});
const forbiddenPrompt = (question: string): Promise<string> => {
  throw new Error(`unexpected prompt: ${question}`);
};

void test("each tool refuses a login for another branch before prompting or writing", async () => {
  const wrong = hostedTarget("preview", "not-the-preview-branch");
  const runs = [
    () => runPgMigrate({ target: wrong, environment: "preview", confirm: forbiddenPrompt }),
    () =>
      runPgGrant({
        target: wrong,
        environment: "preview",
        appRole: "mytuums_app",
        confirm: forbiddenPrompt,
      }),
    () =>
      runAdminCommand({
        command: "promote",
        username: "nobody",
        role: "admin",
        target: wrong,
        environment: "preview",
        confirm: forbiddenPrompt,
      }),
  ];
  for (const run of runs) {
    await assert.rejects(
      run,
      (error: Error) => /branch/u.test(error.message) && !error.message.includes("do-not-print"),
    );
  }
});

void test("the typed confirmation names the environment and branch, not the shared host or password", async () => {
  const captured: string[] = [];
  const refuse = (question: string) => {
    captured.push(question);
    return Promise.resolve("no");
  };
  const preview = hostedTarget("preview", environments.preview.branch);
  const production = hostedTarget("production", environments.production.branch);
  await assert.rejects(
    runPgGrant({
      target: preview,
      environment: "preview",
      appRole: "mytuums_app",
      confirm: refuse,
    }),
    /Confirmation/,
  );
  await assert.rejects(
    runPgGrant({
      target: production,
      environment: "production",
      appRole: "mytuums_app",
      confirm: refuse,
    }),
    /Confirmation/,
  );
  assert.match(captured[0] ?? "", new RegExp(`preview ${environments.preview.branch}`, "u"));
  assert.match(captured[1] ?? "", new RegExp(`production ${environments.production.branch}`, "u"));
  assert.ok(captured.every((question) => !question.includes("do-not-print")));
});

void test("the admin prompt names the environment and branch, not the shared host", async () => {
  const captured: string[] = [];
  const preview = hostedTarget("preview", environments.preview.branch);
  await assert.rejects(
    runAdminCommand({
      command: "promote",
      username: "nobody",
      role: "admin",
      target: preview,
      environment: "preview",
      confirm: (question) => {
        captured.push(question);
        return Promise.resolve("no");
      },
    }),
    /Confirmation/,
  );
  assert.match(captured[0] ?? "", new RegExp(`preview ${environments.preview.branch}`, "u"));
});
