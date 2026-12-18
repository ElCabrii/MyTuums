import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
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

it("serves an asset, a 404, a refused host, /live and a signed-out page without opening a connection", async () => {
  expect((await worker.fetch("/apple-touch-icon.png")).status).toBe(200);
  expect(await worker.settleWorkerConnections()).toBe(0);

  expect((await worker.fetch("/assets/missing.js")).status).toBe(404);
  expect(await worker.settleWorkerConnections()).toBe(0);

  const refused = await worker.fetchOrigin("https://evil.example/login");
  expect(refused.status).toBe(404);
  expect(await worker.settleWorkerConnections()).toBe(0);

  expect((await worker.fetch("/live")).status).toBe(200);
  expect(await worker.settleWorkerConnections()).toBe(0);

  const login = await worker.fetch("/login");
  expect(login.status).toBe(200);
  await login.text();
  expect(await worker.settleWorkerConnections()).toBe(0);
});

it("ships no provider SDK, image or HTTP library inside the Worker bundle", () => {
  // Wrangler's sourcemap names every bundled module; the non-empty check keeps
  // an absent map from passing the exclusion vacuously.
  expect(worker.bundleInputs.length).toBeGreaterThan(0);
  expect(
    worker.bundleInputs.filter((name) => /node_modules\/(?:@aws-sdk|sharp|undici)\//.test(name)),
  ).toEqual([]);
});

it("opens for /health and closes after the answer", async () => {
  const response = await worker.fetch("/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
  expect(await worker.settleWorkerConnections()).toBe(0);
});

it("opens for a signed-in API read, answers, and closes", async () => {
  const response = await worker.fetch("/api/v1/messages/unread-count", { headers: { cookie } });
  expect(response.status).toBe(200);
  const body = z.object({ unreadCount: z.number() }).parse(await response.json());
  expect(body.unreadCount).toBeGreaterThanOrEqual(0);
  expect(await worker.settleWorkerConnections()).toBe(0);
});

it("does not hold a connection while the message stream stays open", async () => {
  const response = await worker.fetch("/events/messages", { headers: { cookie } });
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  // The stream is still open: the request's database must already be closed.
  expect(await worker.settleWorkerConnections()).toBe(0);
  await reader?.cancel().catch(() => {});
});

it("refuses a malformed media path like the D1 app, not with an outage", async () => {
  expect((await worker.fetch("/media/%E0%A4%A")).status).toBe(400);
  expect((await worker.fetch("/media/a%00b")).status).toBe(404);
  expect((await worker.fetch("/live")).status).toBe(200);
});

it("reads the session once for a large signed-in upload", async () => {
  const before = await worker.sessionReads();
  // Not an image, so the route refuses it; the session is read once either way.
  const body = new FormData();
  body.set("content", "padding");
  body.append(
    "attachments",
    new File([new Uint8Array(200_000)], "large.png", { type: "image/png" }),
  );
  const response = await worker.fetchForm(
    "/api/v1/posts",
    { origin: "https://mytuums.com", cookie },
    body,
  );
  expect(response.status).toBe(400);
  await response.text();
  expect(await worker.settleWorkerConnections()).toBe(0);
  expect((await worker.sessionReads()) - before).toBe(1);
});
