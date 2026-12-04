import { afterAll, beforeAll, expect, it } from "vitest";
import { pgTestUrl } from "@my-tuums/db/pg/testing";
import { createPgWorker } from "./pg-worker-harness.js";

let worker: Awaited<ReturnType<typeof createPgWorker>>;

let cookie = "";

beforeAll(async () => {
  // A valid signed session cookie, minted against a database that exists; the
  // worker below points at one that does not, so its environment marker read
  // fails and the identity check refuses every request.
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

it("refuses every request when the database marker cannot be read", async () => {
  const health = await worker.fetch("/health");
  expect(health.status).toBe(503);
  expect(await health.text()).toBe("Service unavailable");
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
  expect(rpc.status).toBe(503);

  const page = await worker.fetch("/", { headers: { cookie } });
  expect(page.status).toBe(503);
  await page.text();
});
