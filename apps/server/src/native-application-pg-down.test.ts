import { afterAll, beforeAll, expect, it } from "vitest";
import { pgTestUrl } from "@my-tuums/db/pg/testing";
import { createPgWorker } from "./pg-worker-harness.js";

let worker: Awaited<ReturnType<typeof createPgWorker>>;

let cookie = "";

beforeAll(async () => {
  // A valid signed session cookie, minted against a database that exists; the
  // worker below points at one that does not, so its session read fails.
  const minted = await createPgWorker();
  cookie = await minted.mintSessionCookie();
  await minted.dispose();
  worker = await createPgWorker({
    connectionString: pgTestUrl("mytuums_missing_test"),
  });
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

it("answers like the D1 app when the database refuses a connection", async () => {
  const health = await worker.fetch("/health");
  expect(health.status).toBe(503);
  expect(await health.json()).toEqual({ status: "error", reason: "database unreachable" });
  expect(health.headers.get("cache-control")).toBe("private, no-store");
  expect(await worker.settleWorkerConnections()).toBe(0);

  const rpc = await worker.fetch("/rpc/post/list", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://mytuums.com",
      "x-csrf-token": "orpc",
      cookie,
    },
    body: JSON.stringify({ json: { feed: "global" } }),
  });
  // Better Auth answers a failed session read as no session: the anonymous
  // post.list refusal is the same 401 D1 gives, and no data is served.
  expect(rpc.status).toBe(401);

  const page = await worker.fetch("/", { headers: { cookie } });
  expect(page.status).toBe(200);
  await page.text();
});
