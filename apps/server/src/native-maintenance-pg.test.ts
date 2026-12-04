import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { MAINTENANCE_MESSAGE, READ_PROCEDURES, WRITE_PROCEDURES } from "@my-tuums/api/maintenance";
import { createPgWorker } from "./pg-worker-harness.js";

/**
 * Maintenance mode against the real Postgres Worker: every write answers 503
 * before its handler, every read still answers, and no table changes. The
 * request-handler unit suite pins the routing; this pins the wiring from
 * MAINTENANCE_MODE through configuration into that handler.
 */

let worker: Awaited<ReturnType<typeof createPgWorker>>;
let cookie = "";

beforeAll(async () => {
  worker = await createPgWorker({ maintenanceMode: "writes-blocked" });
  cookie = await worker.mintSessionCookie();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

/** A full row-count snapshot, so a write to any table cannot hide. */
async function tableCounts(): Promise<Record<string, number>> {
  const { rows } = await worker.database.pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const counts: Record<string, number> = {};
  for (const { table_name: name } of rows) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    const result = await worker.database.pool.query<{ n: number }>(
      `select count(*)::int as n from ${quoted}`,
    );
    counts[name] = result.rows[0]?.n ?? 0;
  }
  return counts;
}

const rpcHeaders = {
  "content-type": "application/json",
  origin: "https://mytuums.com",
  "x-csrf-token": "orpc",
};

type BodyValue =
  | string
  | number
  | boolean
  | null
  | Date
  | readonly BodyValue[]
  | { readonly [key: string]: BodyValue };
type TestBody = { readonly [key: string]: BodyValue };

function rpc(path: string, body: TestBody): Promise<Response> {
  return worker.fetch(`/rpc/${path}`, {
    method: "POST",
    headers: { ...rpcHeaders, cookie },
    body: JSON.stringify({ json: body }),
  });
}

function auth(path: string, method = "POST", body: TestBody = {}): Promise<Response> {
  const headers = { "content-type": "application/json", cookie };
  if (method === "GET") return worker.fetch(`/api/auth${path}`, { method, headers });
  return worker.fetch(`/api/auth${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

const orpcBody = z.object({ json: z.object({ message: z.string() }) });

describe("maintenance mode on Postgres", () => {
  it("answers 503 on every write procedure and changes no row", async () => {
    const before = await tableCounts();
    for (const procedure of WRITE_PROCEDURES) {
      const response = await rpc(procedure, {});
      expect(response.status, procedure).toBe(503);
      const body = orpcBody.parse(await response.json());
      expect(body.json.message, procedure).toBe(MAINTENANCE_MESSAGE);
    }
    expect(await tableCounts()).toEqual(before);
  }, 120_000);

  it("answers 503 on auth writes and writes no session", async () => {
    const before = await tableCounts();
    const signIn = await auth("/sign-in/email", "POST", {
      email: "nobody@example.test",
      password: "not-the-password",
    });
    expect(signIn.status).toBe(503);
    expect(await signIn.json()).toMatchObject({ message: MAINTENANCE_MESSAGE });
    expect((await auth("/callback/google", "GET")).status).toBe(503);
    expect(await tableCounts()).toEqual(before);
  });

  it("keeps every read working", async () => {
    for (const procedure of READ_PROCEDURES) {
      const response = await rpc(procedure, {});
      expect(response.status, procedure).not.toBe(503);
    }
    // A valid input for the most-used reads: they must really answer, not
    // merely get past the gate.
    for (const [procedure, body] of [
      ["me", {}],
      ["post/list", { feed: "global" }],
      ["search/typeahead", { q: "nothing-matches-this" }],
      ["notification/list", {}],
      ["message/conversations", {}],
    ] as const) {
      expect((await rpc(procedure, body)).status, procedure).toBe(200);
    }

    expect((await auth("/get-session", "GET")).status).toBe(200);

    const mediaKey = "link-cards/11111111-1111-4111-8111-111111111111.png";
    await worker.putMedia(mediaKey, new Uint8Array([1, 2, 3]), "image/png");
    expect((await worker.fetch(`/media/${mediaKey}`, { headers: { cookie } })).status).toBe(200);

    for (const path of ["/live", "/health", "/login", "/events/messages"]) {
      expect((await worker.fetch(path, { headers: { cookie } })).status, path).toBe(200);
    }
  }, 120_000);
});

describe("maintenance mode off", () => {
  let live: Awaited<ReturnType<typeof createPgWorker>>;
  let liveCookie = "";

  beforeAll(async () => {
    live = await createPgWorker({ maintenanceMode: "off" });
    liveCookie = await live.mintSessionCookie();
  }, 120_000);

  afterAll(async () => {
    await live?.dispose();
  });

  it("writes and signs in as before", async () => {
    const before = await live.database.pool.query<{ n: number }>(
      "select count(*)::int as n from post",
    );
    const created = await live.fetch("/rpc/post/create", {
      method: "POST",
      headers: { ...rpcHeaders, cookie: liveCookie },
      body: JSON.stringify({ json: { content: "Maintenance off works" } }),
    });
    expect(created.status).toBe(200);
    const after = await live.database.pool.query<{ n: number }>(
      "select count(*)::int as n from post",
    );
    expect((after.rows[0]?.n ?? 0) - (before.rows[0]?.n ?? 0)).toBe(1);

    // The gate is off, so this reaches Better Auth and is refused on its own
    // terms (no such account), never with the maintenance 503.
    const signIn = await live.fetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.test", password: "wrong" }),
    });
    expect(signIn.status).not.toBe(503);
  }, 120_000);
});
