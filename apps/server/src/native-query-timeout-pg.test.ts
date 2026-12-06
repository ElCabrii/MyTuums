import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgWorker } from "./pg-worker-harness.js";

/**
 * A query that never answers must not hold the request or its connection. The
 * app's limit is ten seconds; holding the session table with another
 * connection makes Better Auth's session read block at the database, the same
 * shape as a query that never returns.
 *
 * The answer is the stopped-database answer (see
 * native-slow-db-pg.test.ts): a session read that cannot complete counts as
 * no session, so the same request that a stopped database answers 401 is
 * answered 401 here, never a 500 carrying SQL.
 */

let worker: Awaited<ReturnType<typeof createPgWorker>>;
let cookie = "";

beforeAll(async () => {
  worker = await createPgWorker();
  cookie = await worker.mintSessionCookie();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

it("cuts a locked session query off within the limit, answers like an outage and leaves no connection", async () => {
  const blocker = await worker.database.pool.connect();
  const started = Date.now();
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    await blocker.query("rollback").catch(() => {});
    blocker.release();
  };
  // Without a working limit this would hang forever; the fallback makes it a
  // slow failure instead, still past the limit-plus-two-second assertion.
  const fallback = setTimeout(() => void release(), 15_000);
  try {
    await blocker.query("begin");
    await blocker.query("lock table session in access exclusive mode");

    const response = await worker.fetch("/rpc/post/list", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://mytuums.com",
        "x-csrf-token": "orpc",
        cookie,
      },
      body: JSON.stringify({ json: { feed: "global" } }),
    });

    expect(Date.now() - started).toBeLessThan(12_000);
    // The same answer a stopped database gives this request (native-application-pg-down).
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toMatch(/statement_timeout|pg_sleep|select\s/i);
  } finally {
    clearTimeout(fallback);
    await release();
  }

  expect(await worker.settleWorkerConnections()).toBe(0);
  expect((await worker.fetch("/health")).status).toBe(200);
}, 30_000);
