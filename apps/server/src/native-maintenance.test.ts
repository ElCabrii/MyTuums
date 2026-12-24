import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAINTENANCE_MESSAGE, MAINTENANCE_RETRY_AFTER_SECONDS } from "@my-tuums/api/maintenance";
import { createPgWorker } from "./worker-harness.js";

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

/** Every table, every column, order-independent: one digest per table. */
async function databaseSnapshot(): Promise<Record<string, string>> {
  const tables = await worker.database.pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const snapshot: Record<string, string> = {};
  for (const { table_name: name } of tables.rows) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    const { rows } = await worker.database.pool.query<{ n: number; hash: string }>(
      `select count(*)::int as n,
              md5(coalesce(string_agg(row_to_json(t)::text, '|' order by row_to_json(t)::text), '')) as hash
       from ${quoted} t`,
    );
    snapshot[name] = `${rows[0]?.n ?? 0}:${rows[0]?.hash ?? ""}`;
  }
  return snapshot;
}

/** The one allowed bucket write: a derived image variant under its base key. */
const VARIANT_KEY = /\.w\d+\.webp$/;

const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

type BodyValue =
  | string
  | number
  | boolean
  | null
  | Date
  | readonly BodyValue[]
  | { readonly [key: string]: BodyValue };
type TestBody = { readonly [key: string]: BodyValue };

function auth(path: string, method = "POST", body: TestBody = {}): Promise<Response> {
  const headers = { "content-type": "application/json", cookie };
  if (method === "GET") return worker.fetch(`/api/auth${path}`, { method, headers });
  return worker.fetch(`/api/auth${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

describe("maintenance mode on Postgres", () => {
  it("answers 503 on REST writes and changes no row", async () => {
    const before = await tableCounts();
    // REST writes answer in the REST envelope — the profile upload is refused
    // before its (possibly large) body is buffered.
    for (const [path, method, body] of [
      ["/api/v1/users/someone/follow", "PUT", undefined],
      ["/api/v1/users/someone/follow", "DELETE", undefined],
      ["/api/v1/me/images/avatar", "PUT", new Uint8Array(1024)],
      ["/api/v1/me/follow-requests/someone/accept", "PUT", undefined],
      ["/api/v1/me/follow-requests/someone", "DELETE", undefined],
      ["/api/v1/users/someone/follow-request", "DELETE", undefined],
    ] as const) {
      const response = await worker.fetch(path, {
        method,
        headers: { origin: "https://mytuums.com", cookie },
        body,
      });
      expect(response.status, path).toBe(503);
      expect(response.headers.get("retry-after"), path).toBe(
        String(MAINTENANCE_RETRY_AFTER_SECONDS),
      );
      expect(await response.json(), path).toMatchObject({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: MAINTENANCE_MESSAGE,
          details: {
            reason: "writes-blocked",
            retryAfterSeconds: MAINTENANCE_RETRY_AFTER_SECONDS,
          },
        },
      });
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
    // The passkey ones each store a challenge.
    for (const path of [
      "/callback/google",
      "/passkey/generate-authenticate-options",
      "/passkey/generate-register-options",
    ]) {
      expect((await auth(path, "GET")).status, path).toBe(503);
    }
    expect(await tableCounts()).toEqual(before);
  });

  it("keeps every read working", async () => {
    for (const path of [
      "/api/v1/feeds/global",
      "/api/v1/messages/unread-count",
      "/api/v1/conversations",
    ]) {
      expect((await worker.fetch(path, { headers: { cookie } })).status, path).toBe(200);
    }

    expect((await auth("/get-session", "GET")).status).toBe(200);

    const mediaKey = "link-cards/11111111-1111-4111-8111-111111111111.png";
    await worker.putMedia(mediaKey, new Uint8Array([1, 2, 3]), "image/png");
    expect((await worker.fetch(`/media/${mediaKey}`, { headers: { cookie } })).status).toBe(200);

    for (const path of ["/live", "/health", "/login", "/events/messages"]) {
      expect((await worker.fetch(path, { headers: { cookie } })).status, path).toBe(200);
    }
  }, 120_000);

  it("changes no table or object across GET paths", async () => {
    const pool = worker.database.pool;
    const [me] = (
      await pool.query<{ id: string; username: string }>(
        `select id, username from "user" where email = 'pg-worker@example.test'`,
      )
    ).rows;
    if (!me) throw new Error("the minted session user is missing");

    // The reads need a moderator and a session old enough that Better Auth
    // would refresh it (expiresIn 7d, updateAge 1d: five days left is inside
    // the window, but the session is not expired).
    await pool.query(`update "user" set role = 'staff' where id = $1`, [me.id]);
    await pool.query(
      `update session set updated_at = now() - interval '2 days',
         expires_at = now() + interval '5 days' where user_id = $1`,
      [me.id],
    );

    const otherId = randomUUID();
    await pool.query(
      `insert into "user" (id, name, email, email_verified, username, role, date_of_birth, legal_accepted_at, legal_version)
       values ($1, 'Other', $2, true, $3, 'user', '1995-01-01', now(), '2025-01-01')`,
      [otherId, `${otherId}@example.test`, `other${otherId.replaceAll("-", "").slice(0, 8)}`],
    );

    const postId = randomUUID();
    await pool.query(`insert into post (id, author_id, content) values ($1, $2, $3)`, [
      postId,
      me.id,
      "Maintenance read post",
    ]);

    const [first, second] = me.id < otherId ? [me.id, otherId] : [otherId, me.id];
    const conversationId = randomUUID();
    await pool.query(
      `insert into conversation (id, user_a_id, user_b_id, kind) values ($1, $2, $3, 'direct')`,
      [conversationId, first, second],
    );
    await pool.query(
      `insert into conversation_participant (conversation_id, user_id, status)
       values ($1, $2, 'active'), ($1, $3, 'active')`,
      [conversationId, me.id, otherId],
    );
    await pool.query(
      `insert into message (id, conversation_id, sender_id, body)
       values ($1, $2, $3, 'unread hello')`,
      [randomUUID(), conversationId, otherId],
    );

    const videoId = randomUUID();
    await pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, expires_at)
       values ($1, $2, 'processing', 100, $3, now() + interval '1 hour')`,
      [videoId, me.id, `mytuums-test:${videoId}`],
    );

    // Left alone, Better Auth deletes an expired login it is shown, and every
    // expired verification when a password-reset link is opened.
    const expiredCookie = await worker.mintSessionCookie({
      email: "pg-expired@example.test",
      username: "pgexpired",
    });
    await pool.query(
      `update session set expires_at = now() - interval '1 hour'
       where user_id = (select id from "user" where email = 'pg-expired@example.test')`,
    );
    const resetToken = randomUUID();
    await pool.query(
      `insert into verification (id, identifier, value, expires_at)
       values ($1, $2, $3, now() - interval '1 hour')`,
      [resetToken, `reset-password:${resetToken}`, me.id],
    );

    const mediaKey = "link-cards/22222222-2222-4222-8222-222222222222.png";
    await worker.putMedia(mediaKey, PNG_1X1, "image/png");

    const tablesBefore = await databaseSnapshot();
    const objectsBefore = await worker.listMedia();

    const getPaths = [
      "/",
      `/post/${postId}`,
      "/api/auth/get-session",
      "/api/v1/me",
      `/api/v1/users/${me.username}`,
      `/api/v1/users/${me.username}/followers`,
      `/api/v1/users/${me.username}/following`,
      "/api/v1/me/follow-requests",
      "/api/v1/games",
      "/api/v1/me/favorite-games",
      `/api/v1/users/${me.username}/favorite-games`,
      "/api/v1/search/typeahead?q=pg",
      "/api/v1/search/users?q=pg",
      "/api/v1/search/posts?q=pg",
      "/api/v1/notifications",
      "/api/v1/notifications/unread-count",
      "/api/v1/push/subscription",
      "/events/messages",
      "/live",
      "/health",
      `/media/${mediaKey}`,
      `/media/${mediaKey}.w320.webp`,
    ];
    // The post, message, moderation and video reads. A read
    // may answer 4xx for a missing target or role, but never the write gate or a 5xx.
    const restReads = [
      "/api/v1/feeds/global",
      `/api/v1/posts/${postId}`,
      `/api/v1/link-cards?url=${encodeURIComponent("https://maintenance-read.example.test/new")}`,
      "/api/v1/conversations",
      "/api/v1/message-requests",
      `/api/v1/conversations/${conversationId}/messages`,
      `/api/v1/users/${otherId}/conversation`,
      "/api/v1/messages/unread-count",
      "/api/v1/moderation/cases",
      `/api/v1/moderation/cases/post/${postId}`,
      "/api/v1/moderation/actions",
      "/api/v1/moderation/team-members",
      "/api/v1/moderation/users?q=pg",
      "/api/v1/me/blocks",
      `/api/v1/appeals/previews?postId=${postId}`,
      `/api/v1/videos/${videoId}`,
      "/api/v1/me/pending-videos",
    ];
    for (const path of restReads) {
      const response = await worker.fetch(path, { headers: { cookie } });
      expect(response.status, path).toBeLessThan(500);
      expect(response.status, path).not.toBe(503);
      await response.body?.cancel().catch(() => {});
    }

    for (const path of getPaths) {
      const response = await worker.fetch(path, { headers: { cookie } });
      // A derived variant may be a miss/transform failure; both are reads.
      expect(response.status, path).not.toBe(503);
      if (!path.endsWith(".w320.webp")) expect(response.status, path).toBe(200);
      await response.body?.cancel().catch(() => {});
    }

    const expired = { headers: { cookie: expiredCookie } };
    expect(await (await worker.fetch("/api/auth/get-session", expired)).json()).toBeNull();
    expect((await worker.fetch("/api/v1/me", expired)).status).toBe(401);
    const reset = await worker.fetch(
      `/api/auth/reset-password/${resetToken}?callbackURL=/reset-password`,
      { redirect: "manual" },
    );
    expect(reset.headers.get("location")).toContain("error=INVALID_TOKEN");

    expect(await databaseSnapshot()).toEqual(tablesBefore);

    const objectsAfter = await worker.listMedia();
    const changed = Object.keys(objectsBefore).filter(
      (key) => objectsAfter[key] !== objectsBefore[key],
    );
    expect(changed).toEqual([]);
    const added = Object.keys(objectsAfter).filter((key) => !(key in objectsBefore));
    expect(added.filter((key) => !VARIANT_KEY.test(key))).toEqual([]);
    expect(added.every((key) => VARIANT_KEY.test(key))).toBe(true);
  }, 180_000);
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
    const content = new FormData();
    content.set("content", "Maintenance off works");
    const created = await live.fetchForm(
      "/api/v1/posts",
      { origin: "https://mytuums.com", cookie: liveCookie },
      content,
    );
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
