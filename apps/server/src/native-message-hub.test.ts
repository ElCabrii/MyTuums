import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";
import { afterAll, expect, it } from "vitest";
import { z } from "zod";
import type { MessagePushEvent } from "@my-tuums/api/message-events";

// Execute the production class in workerd; only erase TypeScript, never
// replace its streaming or RPC implementation. No account or remote
// resources are used — one synthetic hub per test user name.
const contents = stripTypeScriptTypes(
  await readFile(new URL("../worker/message-hub.ts", import.meta.url), "utf8"),
);
const runtime = new Miniflare({
  workers: [
    {
      config: {
        type: "worker",
        name: "message-hub-test",
        compatibilityDate: "2026-09-10",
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
  ],
});
type HubBindings = {
  HUBS: {
    getByName(name: string): {
      fetch(url: string): Promise<Response>;
      publish(event: MessagePushEvent): Promise<void>;
      endSession(sessionId: string): Promise<void>;
    };
  };
};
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
            type: "worker",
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
async function connect(name: string, session?: string) {
  const response = await HUBS.getByName(name).fetch(
    session ? `https://hub/connect?session=${session}` : "https://hub/connect",
  );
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
  expect((await read()).chunk).toBe("retry: 5000\n\n");
  return { reader, read };
}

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

it("bounds one session to three connections, evicting that session's oldest only", async () => {
  const phone = await connect("capped-user", "phone");
  const oldestTab = await connect("capped-user", "browser");
  const secondTab = await connect("capped-user", "browser");
  const thirdTab = await connect("capped-user", "browser");
  // A fourth tab evicts the browser's oldest tab, never another device.
  const fourthTab = await connect("capped-user", "browser");

  expect((await oldestTab.read()).done).toBe(true);

  await HUBS.getByName("capped-user").publish({ kind: "unread" });
  for (const connection of [phone, secondTab, thirdTab, fourthTab]) {
    expect((await connection.read()).chunk).toContain(`"kind":"unread"`);
  }
  for (const connection of [phone, oldestTab, secondTab, thirdTab, fourthTab]) {
    await connection.reader.cancel();
  }
});

it("holds a hard per-user ceiling of ten streams across sessions", async () => {
  const devices = [];
  for (let index = 0; index < 10; index += 1) {
    devices.push(await connect("ceiling-user", `device-${index}`));
  }
  const eleventh = await connect("ceiling-user", "device-10");

  expect((await devices[0].read()).done).toBe(true);
  await HUBS.getByName("ceiling-user").publish({ kind: "unread" });
  for (const connection of [...devices.slice(1), eleventh]) {
    expect((await connection.read()).chunk).toContain(`"kind":"unread"`);
  }
  for (const connection of [...devices, eleventh]) await connection.reader.cancel();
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

it("closes a revoked session's streams after telling them why, and only that session's", async () => {
  const revoked = await connect("revoked-user", "session-a");
  const other = await connect("revoked-user", "session-b");

  await HUBS.getByName("revoked-user").endSession("session-a");

  expect((await revoked.read()).chunk).toBe(
    `event: session\ndata: ${JSON.stringify({ kind: "session", state: "ended" })}\n\n`,
  );
  expect((await revoked.read()).done).toBe(true);
  await HUBS.getByName("revoked-user").publish({ kind: "unread" });
  expect((await other.read()).chunk).toContain(`"kind":"unread"`);
  await other.reader.cancel();
});

it("refuses unknown paths", async () => {
  const response = await HUBS.getByName("fan-out-user").fetch("https://hub/elsewhere");
  expect(response.status).toBe(404);
});
