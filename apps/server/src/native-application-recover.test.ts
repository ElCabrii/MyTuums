import { createServer, connect, type Server, type Socket } from "node:net";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pgTestAdminUrl } from "@my-tuums/db/testing";
import { createPgWorker } from "./worker-harness.js";

/**
 * The lead's identity fix, end to end in workerd: a database that is
 * unreachable on the isolate's first request must refuse that request only.
 * Once the database answers again, a later request succeeds without a restart.
 * A TCP proxy in front of the real Postgres makes that outage controllable.
 */
let proxy: Server;
let forwarding = false;
let port = 0;
let worker: Awaited<ReturnType<typeof createPgWorker>>;
const sockets = new Set<Socket>();

beforeAll(async () => {
  const admin = new URL(pgTestAdminUrl());
  const targetHost = admin.hostname;
  const targetPort = Number(admin.port || "5432");
  proxy = createServer((client) => {
    if (!forwarding) {
      client.destroy();
      return;
    }
    const upstream = connect(targetPort, targetHost);
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const finish = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("error", finish);
    client.on("close", finish);
    upstream.on("error", finish);
    upstream.on("close", finish);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).safeParse(proxy.address());
  if (!address.success) throw new Error("No proxy port.");
  port = address.data.port;
  worker = await createPgWorker({
    connectionStringFor: (appUrl) => {
      const proxied = new URL(appUrl);
      proxied.hostname = "127.0.0.1";
      proxied.port = String(port);
      return proxied.toString();
    },
  });
}, 120_000);

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await worker?.dispose();
});

it("recovers on a later request after the first one could not read the database", async () => {
  const first = await worker.fetch("/health");
  expect(first.status).toBe(503);
  expect(await first.text()).toBe("Service unavailable");

  forwarding = true;
  const second = await worker.fetch("/health");
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ status: "ok" });
});
