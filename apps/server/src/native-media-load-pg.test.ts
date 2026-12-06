import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgWorker } from "./pg-worker-harness.js";

// A 1x1 transparent PNG.
const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

let worker: Awaited<ReturnType<typeof createPgWorker>>;
let cookie = "";

beforeAll(async () => {
  worker = await createPgWorker();
  cookie = await worker.mintSessionCookie();
  await worker.putMedia("games/load-test/cover.png", PNG, "image/png");
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

it("serves 200 mixed requests including public, signed-in and refused media", async () => {
  let peak = 0;
  const timer = setInterval(() => {
    void worker.workerConnections().then((count) => {
      if (count > peak) peak = count;
    });
  }, 5);
  const statuses: number[] = [];
  const mediaStatus = (index: number, session: string) => {
    switch (index) {
      case 0:
        return worker.fetch("/media/games/load-test/cover.png");
      case 1:
        return worker.fetch("/media/games/load-test/cover.png", { headers: { cookie: session } });
      default:
        // Message media without a session: refused by its authorizer.
        return worker.fetch("/media/messages/missing/file.png");
    }
  };
  try {
    for (let offset = 0; offset < 200; offset += 20) {
      await Promise.all(
        Array.from({ length: 20 }, async (_, index) => {
          const slot = offset + index;
          const response =
            slot % 4 === 0 ? await mediaStatus(index % 6, cookie) : await worker.fetch("/live");
          statuses.push(response.status);
          await response.body?.cancel().catch(() => {});
        }),
      );
    }
  } finally {
    clearInterval(timer);
  }
  expect(statuses.filter((status) => status >= 500)).toEqual([]);
  expect(peak).toBeLessThanOrEqual(20);
  expect(await worker.settleWorkerConnections()).toBe(0);
}, 120_000);

it("closes the request and finishes its background work when a media client hangs up", async () => {
  for (let index = 0; index < 20; index += 1) {
    const response = await worker.fetch("/media/games/load-test/cover.png", {
      headers: index % 2 === 0 ? { cookie } : {},
    });
    // Hang up before reading the bytes: the cache write still has to finish.
    await response.body?.cancel().catch(() => {});
    expect(await worker.settleWorkerConnections()).toBe(0);
  }
}, 120_000);
