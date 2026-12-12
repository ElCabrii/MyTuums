import { afterAll, beforeAll, expect, it } from "vitest";
import { pgTestUrl } from "@my-tuums/db/testing";
import { createPgWorker } from "./worker-harness.js";

let worker: Awaited<ReturnType<typeof createPgWorker>>;
let cookie = "";

beforeAll(async () => {
  worker = await createPgWorker();
  cookie = await worker.mintSessionCookie();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

function mixed(index: number, base: Awaited<ReturnType<typeof createPgWorker>>, session: string) {
  switch (index % 7) {
    case 0:
      return base.fetch("/", { headers: { cookie: session } });
    case 1:
      return base.fetch("/login");
    case 2:
      return base.fetch("/apple-touch-icon.png");
    case 3:
      return base.fetch("/assets/missing.js");
    case 4:
      return base.fetch("/live");
    case 5:
      return base.fetchOrigin("https://refused.example/");
    default: {
      const body = JSON.stringify({ json: {} });
      return base.fetch("/rpc/message/unreadCount", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
          origin: "https://mytuums.com",
          "x-csrf-token": "orpc",
          cookie: session,
        },
        body,
      });
    }
  }
}

it("serves 200 mixed requests at 20 at once with no connection left behind", async () => {
  let peak = 0;
  const sample = () => {
    void worker.workerConnections().then((count) => {
      if (count > peak) peak = count;
    });
  };
  const timer = setInterval(sample, 5);
  const statuses: number[] = [];
  try {
    for (let offset = 0; offset < 200; offset += 20) {
      const batch = Array.from({ length: 20 }, (_, index) =>
        mixed(offset + index, worker, cookie).then(async (response) => {
          statuses.push(response.status);
          return response.body?.cancel().catch(() => {});
        }),
      );
      await Promise.all(batch);
    }
  } finally {
    clearInterval(timer);
  }
  expect(statuses.filter((status) => status >= 500)).toEqual([]);
  expect(peak).toBeLessThanOrEqual(20);
  expect(await worker.settleWorkerConnections()).toBe(0);
}, 120_000);

it("closes every connection when 50 clients hang up mid-response", async () => {
  for (let offset = 0; offset < 50; offset += 10) {
    await Promise.all(
      Array.from({ length: 10 }, async (_, index) => {
        const response = await mixed(offset + index, worker, cookie);
        const reader = response.body?.getReader();
        await reader?.cancel().catch(() => {});
      }),
    );
  }
  expect(await worker.settleWorkerConnections()).toBe(0);
}, 120_000);

it("answers 20 requests quickly with the database stopped and leaves nothing open", async () => {
  const down = await createPgWorker({
    connectionString: pgTestUrl("mytuums_missing_test"),
  });
  try {
    const downCookie = cookie;
    const started = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) => mixed(index, down, downCookie)),
    );
    const elapsed = Date.now() - started;
    for (const response of responses) await response.body?.cancel().catch(() => {});
    expect(elapsed).toBeLessThan(6000);
    expect(await down.settleWorkerConnections()).toBe(0);
  } finally {
    await down.dispose();
  }
}, 180_000);
