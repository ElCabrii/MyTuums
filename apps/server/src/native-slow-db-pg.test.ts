import { createServer, type Server, type Socket } from "node:net";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgWorker } from "./pg-worker-harness.js";

let slow: Server;
let sockets: Socket[] = [];
let worker: Awaited<ReturnType<typeof createPgWorker>>;
let port = 0;

beforeAll(async () => {
  slow = createServer((socket) => {
    // Accept the connection and never answer the startup handshake.
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).safeParse(slow.address());
  if (!address.success) throw new Error("No slow port.");
  port = address.data.port;
  worker = await createPgWorker({
    connectionString: `postgres://mytuums:mytuums_local_only@127.0.0.1:${port}/mytuums_test`,
  });
}, 120_000);

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  sockets = [];
  await new Promise<void>((resolve) => slow.close(() => resolve()));
  await worker?.dispose();
});

it("ends a slow database request within six seconds with the stopped-database answer", async () => {
  const started = Date.now();
  const health = await worker.fetch("/health");
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(6000);
  expect(health.status).toBe(503);
  expect(await health.json()).toEqual({ status: "error", reason: "database unreachable" });
  expect(await worker.settleWorkerConnections()).toBe(0);
}, 30_000);
