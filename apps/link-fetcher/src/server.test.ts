import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "tsup";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

// Regression: the production Container ignored the idle SIGTERM and never slept.
let outDir: string;
beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "link-fetcher-"));
  await build({ outDir, silent: true });
}, 30_000);
afterAll(() => rm(outDir, { recursive: true, force: true }));

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = z.object({ port: z.number() }).parse(probe.address());
  probe.close();
  await once(probe, "close");
  return port;
}

/** Starts the bundled server. The answered request leaves an idle keep-alive socket behind. */
async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [join(outDir, "server.cjs")], {
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore",
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  await vi.waitFor(
    async () => expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404),
    10_000,
  );
  return { child, port };
}

it.each(["SIGTERM", "SIGINT"] as const)(
  "exits 0 on %s without waiting for an idle keep-alive socket",
  async (signal) => {
    const { child } = await startServer();
    const exited = once(child, "exit");
    const sentAt = Date.now();
    child.kill(signal);
    expect(await exited).toEqual([0, null]);
    expect(Date.now() - sentAt).toBeLessThan(2000);
  },
  15_000,
);

it("exits 0 when a stalled request holds its socket open and the signal repeats", async () => {
  const { child, port } = await startServer();
  const socket = connect(port, "127.0.0.1");
  onTestFinished(() => void socket.destroy());
  // The interim 100 answer proves the server is now waiting for a body that never comes.
  socket.write(
    "POST /fetch HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\nExpect: 100-continue\r\n\r\n",
  );
  await once(socket, "data");
  socket.on("error", () => {});
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  child.kill("SIGTERM");
  expect(await exited).toEqual([0, null]);
}, 15_000);
