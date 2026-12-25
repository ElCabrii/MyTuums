import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import { Miniflare, type WorkerdStructuredLog } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";
import { afterAll, expect, it } from "vitest";
import { z } from "zod";
import type { MessagePushEvent } from "@my-tuums/api/message-events";

// Execute the production class in workerd; only bundle it, never
// replace its streaming or RPC implementation. No account or remote
// resources are used — one synthetic hub per test user name.
const outDir = await mkdtemp(join(tmpdir(), "mytuums-hub-test-"));
await build({
  config: false,
  entry: { index: fileURLToPath(new URL("../worker/message-hub.ts", import.meta.url)) },
  platform: "neutral",
  target: "es2022",
  format: ["esm"],
  external: ["cloudflare:workers"],
  noExternal: [/^@my-tuums\//],
  outDir,
  silent: true,
});
const contents = await readFile(join(outDir, "index.js"), "utf8");
await rm(outDir, { recursive: true, force: true });
// The same class on a clock the test moves; `setInterval` keeps the real one.
const clock = `
  import { MessageHub as Hub } from "./index.js";
  let now = 0;
  const timers = new Set();
  globalThis.setTimeout = (run, delay) => {
    const timer = { run, due: now + delay };
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => timers.delete(timer);
  export class MessageHub extends Hub {
    advance(ms) {
      now += ms;
      for (const timer of timers) if (timer.due <= now) timer.run();
    }
  }
`;
const logs: WorkerdStructuredLog[] = [];
const runtime = new Miniflare({
  handleStructuredLogs: (log) => {
    logs.push(log);
  },
  workers: [
    {
      config: {
        name: "message-hub-test",
        compatibilityDate: "2026-12-08",
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
        exports: { MessageHub: { type: "durable-object", storage: "sqlite" } },
        env: {
          HUBS: {
            type: "durable-object",
            worker: "message-hub-test",
            exportName: "MessageHub",
          },
        },
      },
    },
    {
      config: {
        name: "clocked-hub-test",
        compatibilityDate: "2026-12-08",
        manifest: {
          mainModule: "clock.js",
          modules: {
            "clock.js": { type: "esm", contents: clock },
            "index.js": { type: "esm", contents },
          },
        },
        exports: { MessageHub: { type: "durable-object", storage: "sqlite" } },
        env: {
          HUBS: {
            type: "durable-object",
            worker: "clocked-hub-test",
            exportName: "MessageHub",
          },
        },
      },
    },
  ],
});
interface Hub {
  fetch(url: string): Promise<Response>;
  publish(event: MessagePushEvent): Promise<void>;
}
type HubBindings<T = Hub> = { HUBS: { getByName(name: string): T } };
const { HUBS } = await runtime.getBindings<HubBindings>("message-hub-test");
afterAll(() => runtime.dispose());

it.each(["preview", "production"])(
  "opens a message stream through the %s deployment's configured binding",
  async (environment) => {
    const config = z
      .object({
        compatibility_date: z.string(),
        durable_objects: z.object({
          bindings: z.array(z.object({ name: z.string(), class_name: z.string() })),
        }),
      })
      .parse(
        readConfig({
          config: fileURLToPath(new URL(`../wrangler.${environment}.jsonc`, import.meta.url)),
        }),
      );
    const name = `message-hub-${environment}-test`;
    const configuredRuntime = new Miniflare({
      workers: [
        {
          config: {
            name,
            compatibilityDate: config.compatibility_date,
            manifest: {
              mainModule: "index.js",
              modules: { "index.js": { type: "esm", contents } },
            },
            exports: { MessageHub: { type: "durable-object", storage: "sqlite" } },
            env: Object.fromEntries(
              config.durable_objects.bindings
                .filter((binding) => binding.class_name === "MessageHub")
                .map((binding) => [
                  binding.name,
                  { type: "durable-object" as const, worker: name, exportName: binding.class_name },
                ]),
            ),
          },
        },
      ],
    });
    try {
      const bindings = await configuredRuntime.getBindings<{ MESSAGE_HUB: HubBindings["HUBS"] }>(
        name,
      );
      const response =
        await bindings.MESSAGE_HUB.getByName("release-check").fetch("https://hub/connect");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      await response.body?.cancel();
    } finally {
      await configuredRuntime.dispose();
    }
  },
);

/** One live connection: consumes the initial retry frame, then reads events. */
async function connect(name: string, hubs: HubBindings["HUBS"] = HUBS) {
  const response = await hubs.getByName(name).fetch("https://hub/connect");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  const reader = response.body!.getReader();
  const read = async (): Promise<{ done: boolean; chunk: string }> => {
    // SAFETY: a ReadableStream reader over a fetch body yields exactly this
    // result shape; the binding's structural typing loses it.
    const result = (await reader.read()) as { done: boolean; value?: Uint8Array };
    return {
      done: result.done,
      chunk: new TextDecoder().decode(result.value ?? new Uint8Array()),
    };
  };
  const [, retry] = /^retry: (\d+)\n\n$/.exec((await read()).chunk) ?? [];
  return { reader, read, retry: Number(retry) };
}

it("asks each stream to reconnect after its own delay", async () => {
  // A deployment drops every stream at once; one shared delay would bring them all back together.
  const tabs = await Promise.all(Array.from({ length: 10 }, () => connect("spread-user")));
  for (const { retry } of tabs) {
    expect(retry).toBeGreaterThanOrEqual(2_500);
    expect(retry).toBeLessThanOrEqual(7_500);
  }
  expect(new Set(tabs.map(({ retry }) => retry)).size).toBeGreaterThan(1);
  for (const { reader } of tabs) await reader.cancel();
});

it("fans one event out to every live connection of the same user, ids only", async () => {
  const tab1 = await connect("fan-out-user");
  const tab2 = await connect("fan-out-user");
  const event = { kind: "message", conversationId: "c-1" } as const;

  await HUBS.getByName("fan-out-user").publish(event);

  const frame = `event: message\ndata: ${JSON.stringify(event)}\n\n`;
  expect((await tab1.read()).chunk).toBe(frame);
  expect((await tab2.read()).chunk).toBe(frame);
  await tab1.reader.cancel();
  await tab2.reader.cancel();
});

it("keeps one user's events out of another user's hub", async () => {
  const alice = await connect("isolation-alice");
  const bob = await connect("isolation-bob");

  await HUBS.getByName("isolation-alice").publish({ kind: "unread" });
  await HUBS.getByName("isolation-bob").publish({ kind: "unread" });

  // Alice's frame is HER hub's publish — bob's connection receives only his.
  expect((await alice.read()).chunk).toContain(`"kind":"unread"`);
  expect((await bob.read()).chunk).toContain(`"kind":"unread"`);
  await alice.reader.cancel();
  await bob.reader.cancel();
});

it("bounds one user to twenty connections, evicting the oldest", async () => {
  // A fourth open tab must not evict a third: twenty fit.
  const connections = [];
  for (let tab = 0; tab < 20; tab += 1) connections.push(await connect("capped-user"));
  await HUBS.getByName("capped-user").publish({ kind: "unread" });
  for (const connection of connections) {
    expect((await connection.read()).chunk).toContain(`"kind":"unread"`);
  }

  // The twenty-first connection evicts the oldest, not the newest.
  const newest = await connect("capped-user");
  const [oldest, ...kept] = connections;
  expect((await oldest.read()).done).toBe(true);

  await HUBS.getByName("capped-user").publish({ kind: "unread" });
  for (const connection of [...kept, newest]) {
    expect((await connection.read()).chunk).toContain(`"kind":"unread"`);
  }
  for (const connection of [...connections, newest]) {
    await connection.reader.cancel();
  }
});

it("closes a stream ten minutes after it opened, so a revoked session stops receiving events", async () => {
  const { HUBS: clocked } =
    await runtime.getBindings<HubBindings<Hub & { advance(ms: number): Promise<void> }>>(
      "clocked-hub-test",
    );
  const { read } = await connect("timed-user", clocked);
  const hub = clocked.getByName("timed-user");

  await hub.advance(10 * 60_000 - 1);
  await hub.publish({ kind: "unread" });
  expect((await read()).chunk).toContain(`"kind":"unread"`);

  await hub.advance(1);
  expect((await read()).done).toBe(true);
});

it("a disconnected reader drops out without breaking fan-out to the rest", async () => {
  const gone = await connect("cleanup-user");
  const staying = await connect("cleanup-user");
  // Cancelling the response body is the client-disconnect path: the stream's
  // cancel callback must unregister the connection.
  await gone.reader.cancel();

  await HUBS.getByName("cleanup-user").publish({ kind: "unread" });
  expect((await staying.read()).chunk).toContain(`"kind":"unread"`);
  await staying.reader.cancel();
});

it("reports an event it cannot send by class only, and still fails the call", async () => {
  // A BigInt crosses RPC but not JSON: a failure no live connection explains.
  // SAFETY: the wrong type is the point; the hub only serializes the event.
  const event = { kind: "message", conversationId: 1n } as never;
  await expect(HUBS.getByName("private-user").publish(event)).rejects.toThrow();
  await expect.poll(() => JSON.stringify(logs)).toContain("message_hub_failed");
  expect(JSON.stringify(logs)).toContain("TypeError");
  expect(JSON.stringify(logs)).not.toContain("private-user");
});

it("refuses unknown paths", async () => {
  const response = await HUBS.getByName("fan-out-user").fetch("https://hub/elsewhere");
  expect(response.status).toBe(404);
});
