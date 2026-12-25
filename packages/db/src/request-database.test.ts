import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { sql } from "drizzle-orm";
import {
  createPgTestDatabase,
  pgTestPoolerUrl,
  pgTestUrl,
  type PgTestDatabase,
} from "./testing/index.js";
import { user } from "./schema/index.js";
import {
  createRequestScope,
  DatabaseConnectionError,
  withRequestDatabase,
} from "./request-database.js";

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

/** A client timeout stops waiting, but the server finishes the statement first. */
const settleBackends = async (pattern: string): Promise<number> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const count = await openBackends(pattern);
    if (count === 0) return 0;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return openBackends(pattern);
};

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

void test("a query held by pg_sleep ends within the limit and reports an outage", async () => {
  const app = `mytuums-sleep-${randomUUID()}`;
  const started = Date.now();

  try {
    await withRequestDatabase(
      pgTestUrl(db.name),
      (request) => request.db.execute(sql`select pg_sleep(5)`),
      { applicationName: app, queryTimeoutMillis: 1_000 },
    );
    assert.fail("expected the query to be cut off");
  } catch (failure) {
    // Drizzle wraps what the driver throws; the driver error is the cause.
    const error = failure instanceof Error ? failure.cause : failure;
    if (!(error instanceof DatabaseConnectionError)) throw failure;
  }

  assert.ok(Date.now() - started < 3_000, "the limit plus two seconds must be enough");
  assert.equal(await settleBackends(`${app}%`), 0, "a timed-out request leaves no backend");
});

void test("a query blocked by another connection's lock ends within the limit", async () => {
  const app = `mytuums-lock-${randomUUID()}`;
  const blocker = await db.pool.connect();
  const started = Date.now();
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    await blocker.query("rollback").catch(() => {});
    blocker.release();
  };
  // If the limit does not fire, release anyway so the suite fails instead of hanging.
  const fallback = setTimeout(() => void release(), 5_000);
  try {
    await blocker.query("begin");
    await blocker.query('lock table "user" in access exclusive mode');
    await assert.rejects(
      withRequestDatabase(
        pgTestUrl(db.name),
        (request) => request.db.execute(sql`select id from "user" limit 1`),
        { applicationName: app, queryTimeoutMillis: 1_000 },
      ),
      (failure: Error) => {
        const error = failure.cause instanceof Error ? failure.cause : failure;
        return error instanceof DatabaseConnectionError;
      },
    );
    assert.ok(Date.now() - started < 3_000, "the limit plus two seconds must be enough");
  } finally {
    clearTimeout(fallback);
    await release();
  }
  // Releasing the blocker lets the server finish the statement the client gave up on.
  assert.equal(await settleBackends(`${app}%`), 0, "a timed-out request leaves no backend");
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

void test("a failed query hides its bound values and keeps the SQLSTATE", async () => {
  await withRequestDatabase(pgTestUrl(db.name), async ({ db: request }) => {
    const secret = `secret-${randomUUID()}`;
    await assert.rejects(request.execute(sql`select ${secret}::uuid`), (failure: Error) => {
      const text = `${failure.message}\n${String(failure)}`;
      assert.equal(text.includes(secret), false, "the bound value must not reach the caller");
      // SAFETY: Postgres sets `code` to a SQLSTATE string on a rejected query.
      assert.equal((failure as { code?: string }).code, "22P02");
      return true;
    });
  });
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

void test("one shared handle gives each request its own connection and transaction", async () => {
  const app = `mytuums-scope-${randomUUID()}`;
  const scope = createRequestScope(pgTestUrl(db.name), { applicationName: app });
  await assert.rejects(scope.db.execute(sql`select 1`), (error: Error) =>
    /outside a request/.test(String(error.cause)),
  );
  const pid = async () =>
    (await scope.db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0].pid;
  const requests = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      scope.run(async () => {
        const first = await pid();
        const inside = await scope.db.transaction(async (tx) => {
          const found = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          await new Promise((resolve) => setTimeout(resolve, index));
          return found.rows[0].pid;
        });
        return [first, inside, await pid()];
      }),
    ),
  );
  for (const seen of requests)
    assert.equal(new Set(seen).size, 1, "a request keeps its connection");
  assert.equal(new Set(requests.map(([first]) => first)).size, 12, "requests never share one");
  assert.equal(await openBackends(app), 0);
});

void test("background work keeps the connection open, then closes it", async () => {
  const app = `mytuums-wait-${randomUUID()}`;
  const scope = createRequestScope(pgTestUrl(db.name), { applicationName: app });
  const background: Promise<unknown>[] = [];
  let seen = 0;
  const answer = await scope.run(
    async (waitUntil) => {
      await scope.db.execute(sql`select 1`);
      waitUntil(
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await scope.db.execute(sql`select 1`);
          seen += 1;
          waitUntil(scope.db.execute(sql`select 1`).then(() => (seen += 1)));
        })(),
      );
      waitUntil(Promise.reject(new Error("a failed task")));
      return "answer";
    },
    (promise) => background.push(promise),
  );
  assert.equal(answer, "answer");
  assert.equal(seen, 0, "the answer does not wait for background work");
  assert.equal(await openBackends(app), 1);
  await Promise.all(background);
  assert.equal(seen, 2);
  assert.equal(await openBackends(app), 0);
  await assert.rejects(
    scope.run(async () => {
      await scope.db.execute(sql`select 1`);
      throw new Error("handler failed");
    }),
    /handler failed/,
  );
  assert.equal(await openBackends(app), 0, "a failed request closes too");
});

void test("a query trace sees the verb and the outcome, never the SQL", async () => {
  const seen: string[] = [];
  const secret = `secret-${randomUUID()}`;
  await withRequestDatabase(
    pgTestUrl(db.name),
    async ({ db: request }) => {
      const { rows } = await request.execute<{ n: number }>(sql`select 1 as n`);
      assert.equal(rows[0].n, 1, "the trace returns the query's own result");
      await request.transaction((tx) => tx.execute(sql`with x as (select 1) select * from x`));
      await assert.rejects(request.execute(sql`select ${secret}::uuid`), { code: "22P02" });
      await request.execute(sql`table "user"`);
    },
    {
      onQueryTrace: async (operation, run) => {
        try {
          const result = await run();
          seen.push(`${operation} ok`);
          return result;
        } catch (error) {
          seen.push(`${operation} failed`);
          throw error;
        }
      },
    },
  );
  assert.deepEqual(seen, [
    "select ok",
    "begin ok",
    "with ok",
    "commit ok",
    "select failed",
    "query ok",
  ]);
});

void test("a failed background task is reported, content-free by default", async (t) => {
  const failure = Object.assign(new TypeError("secret-message"), { code: "57014" });
  const logged = t.mock.method(console, "error", () => {});
  const runWith = (onBackgroundError?: (cause: unknown) => void) =>
    createRequestScope(pgTestUrl(db.name), { onBackgroundError }).run((waitUntil) => {
      waitUntil(Promise.reject(failure));
      return Promise.resolve("answer");
    });

  assert.equal(await runWith(), "answer");
  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments),
    [[{ event: "background_task_failed", errorClass: "TypeError", dbCode: "57014" }]],
  );

  const reported: unknown[] = [];
  assert.equal(await runWith((cause) => reported.push(cause)), "answer");
  assert.deepEqual(reported, [failure]);
  assert.equal(logged.mock.callCount(), 1, "the callback replaces the default log");

  const throwing = runWith(() => {
    throw new Error("reporter down");
  });
  assert.equal(await throwing, "answer");
});

/** Stands between a client and Postgres, and counts how often the client sent after an answer. */
async function countingRelay(connectionString: string) {
  const url = new URL(connectionString);
  const { hostname, port } = url;
  let trips = 0;
  let answered = true;
  const relay = createServer((client) => {
    const server = connect(Number(port), hostname);
    client.on("data", (bytes) => {
      if (answered) trips += 1;
      answered = false;
      server.write(bytes);
    });
    server.on("data", (bytes) => {
      answered = true;
      client.write(bytes);
    });
    client.on("close", () => server.destroy());
    server.on("close", () => client.destroy());
  });
  await once(relay.listen(0, "127.0.0.1"), "listening");
  // SAFETY: a TCP server that is listening always has an AddressInfo.
  url.host = `127.0.0.1:${(relay.address() as AddressInfo).port}`;
  return {
    url: url.toString(),
    async during(work: () => Promise<void>): Promise<number> {
      trips = 0;
      await work();
      return trips;
    },
    close: () => relay.close(),
  };
}

// Each trip is about 3 ms in production, and every write is a transaction.
void test("a transaction's BEGIN costs no trip of its own", async () => {
  const relay = await countingRelay(pgTestUrl(db.name));
  try {
    await withRequestDatabase(relay.url, async ({ db: request }) => {
      await request.execute(sql`select 1`);
      const trips = await relay.during(async () => {
        await request.transaction((tx) => tx.execute(sql`select ${"one"}::text`));
      });
      assert.equal(trips, 2, "BEGIN with the statement, then COMMIT");
    });
  } finally {
    relay.close();
  }
});

// Both wait for the connection to open, and the BEGIN must not reach the query there.
void test("a query started before a transaction is not rolled back with it", async () => {
  await withRequestDatabase(pgTestUrl(db.name), async ({ db: request }) => {
    const add = (id: string) =>
      sql`insert into "user" (id, name, email) values (${id}, 'n', ${id})`;
    // `then` starts it: a Drizzle query on its own waits to be awaited.
    const beside = request.execute(add("beside")).then(({ rowCount }) => rowCount);
    await assert.rejects(
      request.transaction(async (tx) => {
        await tx.execute(add("inside"));
        throw new Error("undo");
      }),
      { message: "undo" },
    );
    assert.equal(await beside, 1);
    const { rows } = await request.execute<{ id: string }>(
      sql`select id from "user" where id in ('beside', 'inside')`,
    );
    assert.deepEqual(rows, [{ id: "beside" }]);
  });
});

void test("a transaction whose first statement fails is rolled back", async () => {
  await withRequestDatabase(pgTestUrl(db.name), async ({ db: request }) => {
    await assert.rejects(
      request.transaction((tx) => tx.execute(sql`select 1 / ${0}::integer`)),
      { code: "22012" },
    );
    // A transaction left open would refuse this one.
    await request.execute(sql`select 1`);
  });
});

// PgBouncer lends each server connection to one transaction at a time. BEGIN leaves
// together with the statement after it, so pin that both land on the same connection.
void test("480 transactions sharing PgBouncer's connections never mix", async () => {
  const pooler = new URL(pgTestPoolerUrl());
  pooler.pathname = `/${db.name}`;
  await db.pool.query("create table mix (n integer primary key)");
  const read = sql`select pg_current_xact_id()::text as id`;
  const ids: string[] = [];
  // Four clients for each of the pool's 20 connections, and every other transaction rolls back.
  await Promise.all(
    Array.from({ length: 80 }, (_, client) =>
      withRequestDatabase(pooler.toString(), async ({ db: request }) => {
        for (let n = client * 6; n < client * 6 + 6; n += 1) {
          const undo = n % 2 === 1;
          const work = request.transaction(async (tx) => {
            const first = (await tx.execute<{ id: string }>(read)).rows[0].id;
            await tx.execute(sql`insert into mix values (${n})`);
            const last = (await tx.execute<{ id: string }>(read)).rows[0].id;
            assert.equal(last, first, "one transaction from BEGIN to COMMIT");
            ids.push(first);
            if (undo) throw new Error("undo");
          });
          await (undo ? assert.rejects(work, { message: "undo" }) : work);
        }
      }),
    ),
  );
  assert.equal(new Set(ids).size, 480, "no two requests may share a transaction");
  const { rows } = await db.pool.query<{ kept: number; undone: number }>(
    `select count(*) filter (where n % 2 = 0) as kept, count(*) filter (where n % 2 = 1) as undone
     from mix`,
  );
  assert.deepEqual(rows[0], { kept: 240, undone: 0 }, "exactly the rolled back writes are gone");
});
