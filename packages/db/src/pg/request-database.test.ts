import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { sql } from "drizzle-orm";
import { createPgTestDatabase, pgTestUrl, type PgTestDatabase } from "./testing.js";
import { user } from "./schema/index.js";
import { DatabaseConnectionError, withRequestDatabase } from "./request-database.js";

let db: PgTestDatabase;
before(async () => {
  db = await createPgTestDatabase();
});
after(async () => {
  await db.drop();
});

const openBackends = async (pattern: string): Promise<number> =>
  Number(
    (
      await db.pool.query<{ count: number }>(
        "select count(*)::int as count from pg_stat_activity where application_name like $1",
        [pattern],
      )
    ).rows[0].count,
  );

void test("two concurrent requests get two connections and leave none open", async () => {
  const run = `mytuums-req-${randomUUID()}`;
  const pattern = `${run}-%`;
  const countsWhileOpen: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const requests = [0, 1].map((index) =>
    withRequestDatabase(
      pgTestUrl(db.name),
      async (request) => {
        const { rows } = await request.db.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid`,
        );
        countsWhileOpen.push(await openBackends(pattern));
        await gate;
        return Number(rows[0].pid);
      },
      { applicationName: `${run}-${index}` },
    ),
  );

  while (countsWhileOpen.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(countsWhileOpen, [2, 2], "both requests must be connected at once");
  release();

  const pids = await Promise.all(requests);
  assert.equal(new Set(pids).size, 2, "each request must own a distinct backend");
  assert.equal(await openBackends(pattern), 0, "closing must leave no backend behind");
});

void test("a request that never queries opens nothing", async () => {
  const app = `mytuums-lazy-${randomUUID()}`;
  await withRequestDatabase(
    pgTestUrl(db.name),
    async (request) => {
      assert.equal(await openBackends(`${app}%`), 0, "no backend before the first query");
      await request.close();
    },
    { applicationName: app },
  );
  assert.equal(await openBackends(`${app}%`), 0, "closing an unused handle is a no-op");
});

void test("a failed connect is a clear, credential-free error", async () => {
  const connectionString = "postgres://mytuums:super-secret-password@127.0.0.1:59999/postgres";

  try {
    await withRequestDatabase(connectionString, (request) => request.db.execute(sql`select 1`), {
      connectionTimeoutMillis: 1_000,
    });
    assert.fail("expected a connection error");
  } catch (failure) {
    // Drizzle wraps what the driver throws.
    const error = failure instanceof Error ? failure.cause : failure;
    if (!(error instanceof DatabaseConnectionError)) throw failure;
    assert.equal(error.code, "ECONNREFUSED");
    assert.equal(
      error.message.includes("super-secret-password") ||
        error.message.includes(connectionString) ||
        error.message.includes("59999"),
      false,
      "the connection string and its parts must not leak",
    );
  }
});

void test("building a query opens nothing, and the first await opens one connection", async () => {
  const app = `mytuums-first-${randomUUID()}`;
  await withRequestDatabase(
    pgTestUrl(db.name),
    async ({ db: request }) => {
      const query = request.select({ n: sql<number>`count(*)` }).from(user);
      assert.equal(await openBackends(app), 0, "a query that is not awaited opens nothing");
      const [[row], executed] = await Promise.all([
        query,
        request.execute<{ n: number }>(sql`select count(*) as n from "user"`),
      ]);
      assert.deepEqual([row.n, executed.rows[0].n], [0, 0], "counts are numbers");
      assert.equal(await openBackends(app), 1, "two queries at once share one connection");
    },
    { applicationName: app },
  );
  assert.equal(await openBackends(app), 0);
});

void test("a transaction commits, rolls back, and refuses to mix with another", async () => {
  await withRequestDatabase(pgTestUrl(db.name), async ({ db: request }) => {
    const add = (id: string) =>
      sql`insert into "user" (id, name, email) values (${id}, 'n', ${id})`;
    await request.transaction((tx) => tx.execute(add("kept")));
    await assert.rejects(
      request.transaction(async (tx) => {
        await tx.execute(add("lost"));
        throw new Error("undo");
      }),
      /undo/,
    );
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = request.transaction(async (tx) => {
      await tx.execute(add("first"));
      await gate;
    });
    await assert.rejects(
      request.transaction((tx) => tx.execute(add("mixed"))),
      /already running a transaction/,
    );
    release();
    await first;
    await request.transaction((tx) => tx.execute(add("after")));
    const { rows } = await request.execute<{ id: string }>(sql`select id from "user" order by id`);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["after", "first", "kept"],
    );
  });
});
