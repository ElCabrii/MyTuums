import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { createPgAuth } from "@my-tuums/auth/pg";
import type { AuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import type { OutgoingEmail } from "@my-tuums/auth";
import { followUser } from "./follow-lifecycle.js";

/**
 * The REAL privacy switch: Better Auth's `updateUser`, not a local helper.
 * The switch is one `UPDATE "user" SET is_private` whose row lock is the same
 * lock every relationship transaction takes first.
 *
 * Each round holds the switch inside an AFTER UPDATE trigger (so its row lock
 * is held and its transaction is in flight), starts a follow, then lets both
 * finish. The follow must wait behind the switch and create a request, never
 * an edge: a private account gained no unapproved follower.
 */

const GATE = 918_273;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let pgDb: PgTestDatabase;
let db: ReturnType<typeof createPgDatabase>;
let auth: ReturnType<typeof createPgAuth>;
let target: string;
let follower: string;
let headers: Headers;
let gate: Awaited<ReturnType<PgTestDatabase["connect"]>>;
const emails: OutgoingEmail[] = [];

const rateLimitStorage: AuthRateLimitStorage = {
  consume: () => Promise.resolve({ allowed: true, retryAfter: null }),
  get: () => Promise.resolve(null),
  set: () => Promise.resolve(),
};

function cookieHeader(response: Headers): string {
  return (response.get("set-cookie") ?? "")
    .split(/,(?=\s*[\w.]+=)/)
    .map((part) => part.trim().split(";")[0])
    .join("; ");
}

function verificationToken(email: OutgoingEmail | undefined): string {
  const match = /[?&]token=([^&\s"'<]+)/.exec(`${email?.text ?? ""} ${email?.html ?? ""}`);
  if (!match) throw new Error("verification email carried no token");
  return decodeURIComponent(match[1]);
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function switching(): Promise<boolean> {
  const result = await pgDb.pool.query(
    "select 1 from pg_locks where locktype = 'advisory' and not granted",
  );
  return (result.rowCount ?? 0) > 0;
}

async function followState(): Promise<{ edge: boolean; request: number; isPrivate: boolean }> {
  const [edge, request, userRow] = await Promise.all([
    pgDb.pool.query("select 1 from follow where follower_id = $1 and following_id = $2", [
      follower,
      target,
    ]),
    pgDb.pool.query<{ count: number }>(
      "select count(*)::int as count from follow_request where requester_id = $1 and target_id = $2",
      [follower, target],
    ),
    pgDb.pool.query<{ is_private: boolean }>('select is_private from "user" where id = $1', [
      target,
    ]),
  ]);
  return {
    edge: edge.rowCount === 1,
    request: request.rows[0].count,
    isPrivate: userRow.rows[0].is_private,
  };
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  auth = createPgAuth({
    db,
    origin: "http://localhost:3001",
    secret: "vitest-privacy-secret-at-least-32-chars",
    sendEmail: (email) => {
      emails.push(email);
      return Promise.resolve();
    },
    rateLimitStorage,
    rateLimitEnabled: false,
  });

  const email = `pg-privacy+${randomUUID()}@example.com`;
  await auth.api.signUpEmail({
    body: {
      email,
      password: "postgres-Sup3rSecret!",
      name: "Privacy Target",
      username: `privacy${randomUUID().replaceAll("-", "").slice(0, 8)}`,
      dateOfBirth: new Date("1995-01-01"),
      legalAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
    },
  });
  await auth.api.verifyEmail({
    query: { token: verificationToken(emails.find((mail) => mail.to === email)) },
  });
  const signedIn = await auth.api.signInEmail({
    body: { email, password: "postgres-Sup3rSecret!" },
    returnHeaders: true,
  });
  target = signedIn.response.user.id;
  headers = new Headers({ cookie: cookieHeader(signedIn.headers) });

  follower = randomUUID();
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username)
     values ($1, 'Follower', $1 || '@example.test', true, $1)`,
    [follower],
  );

  // AFTER UPDATE: the row lock is already held while the trigger waits, so a
  // follow that starts now genuinely blocks behind the switch.
  await pgDb.pool.query(`create function gate_privacy() returns trigger
    language plpgsql as $$ begin perform pg_advisory_xact_lock(${GATE}); return NEW; end $$`);
  await pgDb.pool.query(`create trigger gate_privacy after update of is_private on "user"
    for each row when (old.is_private is distinct from new.is_private)
    execute function gate_privacy()`);

  gate = await pgDb.connect();
});
afterAll(async () => {
  await gate.query("select pg_advisory_unlock_all()");
  gate.release();
  await pgDb.drop();
});

it("serializes updateUser against follow, so a private switch never gains an unapproved follower", async () => {
  for (let round = 0; round < 100; round += 1) {
    await pgDb.pool.query('update "user" set is_private = false where id = $1', [target]);
    await pgDb.pool.query("delete from follow where follower_id = $1 and following_id = $2", [
      follower,
      target,
    ]);
    await pgDb.pool.query("delete from follow_request where requester_id = $1 and target_id = $2", [
      follower,
      target,
    ]);

    await gate.query("select pg_advisory_lock($1)", [GATE]);
    try {
      // The real app path: Better Auth writes isPrivate.
      // SAFETY: `isPrivate` is a declared additional field; the generated
      // client body type lists only Better Auth's own user columns.
      const switchResult = auth.api.updateUser({
        body: { isPrivate: true },
        headers,
      } as Parameters<typeof auth.api.updateUser>[0]);
      await waitFor(switching, "the privacy update to hold its row lock");

      const followResult = followUser(db, follower, target);
      // Give the follow time to reach the row lock before releasing the switch.
      await sleep(5);
      await gate.query("select pg_advisory_unlock($1)", [GATE]);

      await switchResult;
      const result = await followResult;
      const state = await followState();

      expect(state.isPrivate, `round ${round}`).toBe(true);
      expect(result, `round ${round}`).toEqual({
        userId: target,
        followerCount: 0,
        viewerIsFollowing: false,
        requested: true,
      });
      expect(state.edge, `round ${round}`).toBe(false);
      expect(state.request, `round ${round}`).toBe(1);
    } finally {
      await gate.query("select pg_advisory_unlock($1)", [GATE]);
    }
  }
}, 120_000);

it("leaves one coherent state when updateUser and follow start together", async () => {
  for (let round = 0; round < 100; round += 1) {
    await pgDb.pool.query('update "user" set is_private = false where id = $1', [target]);
    await pgDb.pool.query("delete from follow where follower_id = $1 and following_id = $2", [
      follower,
      target,
    ]);
    await pgDb.pool.query("delete from follow_request where requester_id = $1 and target_id = $2", [
      follower,
      target,
    ]);

    const [, result] = await Promise.all([
      // SAFETY: same additional field as above.
      auth.api.updateUser({ body: { isPrivate: true }, headers } as Parameters<
        typeof auth.api.updateUser
      >[0]),
      followUser(db, follower, target),
    ]);
    const state = await followState();

    // Neither outcome is mixed: an approved edge or a pending request, never
    // both, and never an edge the follow did not report.
    expect(state.edge && state.request > 0, `round ${round}`).toBe(false);
    expect(result.viewerIsFollowing, `round ${round}`).toBe(state.edge);
  }
}, 120_000);
