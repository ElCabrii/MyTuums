import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { GamingSyncPayload } from "./schema/app.js";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import { insertUser } from "./test-support.js";

/** Migrations 0017, 0020 and 0028: what Gaming must learn is recorded with the change itself. */

let database: PgTestDatabase;
let pool: PgTestDatabase["pool"];
before(async () => {
  database = await createPgTestDatabase();
  pool = database.pool;
});
after(async () => {
  await database.drop();
});

const PUBLISH = `insert into user_gaming_account
  (link_id, user_id, provider, display_name, consented_at, consent_version)
  values ($1, $2, 'steam', 'Player', now(), 'v1')`;

const newLinkId = () => randomBytes(12).toString("base64url");

async function publish(userId: string, linkId = newLinkId()): Promise<string> {
  await pool.query(PUBLISH, [linkId, userId]);
  return linkId;
}

async function insertAttempt(
  userId: string,
  status = "verifying",
  commitBefore: Date | null = null,
): Promise<string> {
  const linkId = newLinkId();
  const sessionId = randomUUID();
  await pool.query(
    `insert into session (id, expires_at, token, updated_at, user_id)
     values ($1, now() + interval '1 day', $1, now(), $2)`,
    [sessionId, userId],
  );
  await pool.query(
    `insert into gaming_link_attempt
       (link_id, user_id, session_id, provider, state_hash, provider_code_verifier, status, expires_at, commit_before)
     values ($1, $2, $3, 'steam', $1, 'verifier', $4, now() + interval '10 minutes', $5)`,
    [linkId, userId, sessionId, status, commitBefore],
  );
  return linkId;
}

interface Intent {
  desired_state: string;
  revision: number;
  payload: GamingSyncPayload;
  attempts: number;
  next_attempt_at: Date;
  lease_until: Date | null;
}

const intentOf = async (linkId: string): Promise<Intent | undefined> =>
  (await pool.query<Intent>("select * from gaming_sync_intent where link_id = $1", [linkId]))
    .rows[0];

const stateOf = async (linkId: string) => {
  const intent = await intentOf(linkId);
  return intent && { state: intent.desired_state, revision: intent.revision };
};

/** As if a worker had failed three times and holds a lease on the old state. */
const claim = (linkId: string) =>
  pool.query(
    `update gaming_sync_intent set attempts = 3, lease_until = now() + interval '1 hour',
       next_attempt_at = now() + interval '1 hour' where link_id = $1`,
    [linkId],
  );

const isDueNow = (intent: Intent | undefined) =>
  intent?.attempts === 0 &&
  intent.lease_until === null &&
  intent.next_attempt_at.getTime() <= Date.now() + 1000;

void test("a new link sends its settings once, as revision 1", async () => {
  const linkId = await publish(await insertUser(pool));
  const intent = await intentOf(linkId);
  assert.deepEqual(await stateOf(linkId), { state: "active", revision: 1 });
  assert.deepEqual(intent?.payload, {
    publicProfile: false,
    syncLibrary: true,
    syncAchievements: false,
    syncDota2: false,
  });
});

void test("a synced preference always gets a newer revision; a Core-only one sends nothing", async () => {
  const linkId = await publish(await insertUser(pool));
  await claim(linkId);
  await pool.query(
    "update user_gaming_account set visibility = 'everyone', show_ranks = false where link_id = $1",
    [linkId],
  );
  assert.equal((await intentOf(linkId))?.attempts, 3);

  // A writer that forgets the revision, or sends an old one, cannot lose an opt-in or opt-out.
  await pool.query(
    "update user_gaming_account set public_stats_profile = true where link_id = $1",
    [linkId],
  );
  const optedIn = await intentOf(linkId);
  assert.deepEqual(await stateOf(linkId), { state: "active", revision: 2 });
  assert.deepEqual(optedIn?.payload, {
    publicProfile: true,
    syncLibrary: true,
    syncAchievements: false,
    syncDota2: false,
  });
  assert.ok(isDueNow(optedIn));

  await pool.query(
    "update user_gaming_account set public_stats_profile = false, revision = 1 where link_id = $1",
    [linkId],
  );
  assert.deepEqual(await stateOf(linkId), { state: "active", revision: 3 });
  // A writer that raises it itself is not raised twice.
  await pool.query(
    "update user_gaming_account set show_library = true, revision = revision + 1 where link_id = $1",
    [linkId],
  );
  assert.deepEqual(await stateOf(linkId), { state: "active", revision: 4 });
});

/** The two consents Gaming hears of. The third, game pages, is Core's alone. */
for (const [setting, column] of [
  ["syncAchievements", "achievements"],
  ["syncDota2", "dota2"],
] as const) {
  void test(`${setting} is on only with a dated consent, on Steam, and Gaming hears of each change`, async () => {
    const linkId = await publish(await insertUser(pool));
    const save = (set: string) =>
      pool.query(`update user_gaming_account set ${set} where link_id = $1`, [linkId]);
    const isSent = async (isOn: boolean, revision: number) => {
      const intent = await intentOf(linkId);
      assert.deepEqual(intent?.payload, {
        publicProfile: false,
        syncLibrary: true,
        syncAchievements: false,
        syncDota2: false,
        [setting]: isOn,
      });
      assert.equal(intent?.revision, revision);
      assert.ok(isDueNow(intent));
    };
    await save(`${column}_consented_at = now(), ${column}_consent_version = 'v1'`);
    await isSent(true, 2);
    await claim(linkId);
    await save(`${column}_consented_at = null, ${column}_consent_version = null`);
    await isSent(false, 3);

    for (const set of [
      `${column}_consented_at = now()`,
      `${column}_consent_version = 'v1'`,
      `provider = 'riot', ${column}_consented_at = now(), ${column}_consent_version = 'v1'`,
    ]) {
      await assert.rejects(save(set), new RegExp(`user_gaming_account_${column}`), set);
    }
  });
}

void test("game pages need a dated consent, on Steam, and Gaming never hears of it", async () => {
  const linkId = await publish(await insertUser(pool));
  await claim(linkId);
  const before = await intentOf(linkId);
  const save = (set: string) =>
    pool.query<{ revision: number }>(
      `update user_gaming_account set ${set} where link_id = $1 returning revision`,
      [linkId],
    );
  for (const set of [
    "game_pages_consented_at = now(), game_pages_consent_version = 'v1'",
    "game_pages_consented_at = null, game_pages_consent_version = null",
  ]) {
    assert.equal((await save(set)).rows[0]?.revision, 1, set);
    assert.deepEqual(await intentOf(linkId), before, set);
  }

  for (const set of [
    "game_pages_consented_at = now()",
    "game_pages_consent_version = 'v1'",
    "provider = 'riot', game_pages_consented_at = now(), game_pages_consent_version = 'v1'",
  ]) {
    await assert.rejects(save(set), /user_gaming_account_game_pages/, set);
  }
});

void test("deleting a link, directly or with its account, tells Gaming to unlink", async () => {
  const direct = await publish(await insertUser(pool));
  await claim(direct);
  await pool.query("delete from user_gaming_account where link_id = $1", [direct]);

  const ownerId = await insertUser(pool);
  const cascaded = await publish(ownerId);
  // Already delivered: the unlink needs a new row.
  await pool.query("delete from gaming_sync_intent where link_id = $1", [cascaded]);
  await pool.query('delete from "user" where id = $1', [ownerId]);

  for (const linkId of [direct, cascaded]) {
    const intent = await intentOf(linkId);
    assert.deepEqual(await stateOf(linkId), { state: "unlinked", revision: 2 });
    assert.deepEqual(intent?.payload, {});
    assert.ok(isDueNow(intent));
  }
});

void test("a ban or a deletion request pauses every link, and only the end of both resumes them", async () => {
  const userId = await insertUser(pool);
  const other = await publish(await insertUser(pool));
  const links = [await publish(userId), await publish(userId)];
  const steps: [set: string, state: string][] = [
    ["banned = true, ban_reason = 'spam'", "paused"],
    ["deletion_requested_at = now()", "paused"],
    ["banned = false, ban_reason = null", "paused"],
    ["deletion_requested_at = null", "active"],
  ];
  for (const [index, [set, state]] of steps.entries()) {
    await Promise.all(links.map(claim));
    await pool.query(`update "user" set ${set} where id = $1`, [userId]);
    for (const linkId of links) {
      assert.deepEqual(await stateOf(linkId), { state, revision: index + 2 }, set);
      assert.ok(isDueNow(await intentOf(linkId)), set);
    }
  }

  await pool.query('update "user" set bio = $2, banned = banned where id = $1', [userId, "hi"]);
  assert.deepEqual(await stateOf(links[0]), { state: "active", revision: 5 });
  assert.deepEqual(await stateOf(other), { state: "active", revision: 1 });
});

void test("a preference saved while paused stays paused", async () => {
  const userId = await insertUser(pool);
  const linkId = await publish(userId);
  await pool.query('update "user" set deletion_requested_at = now() where id = $1', [userId]);
  await pool.query(
    "update user_gaming_account set public_stats_profile = true where link_id = $1",
    [linkId],
  );
  assert.deepEqual(await stateOf(linkId), { state: "paused", revision: 3 });
});

void test("a link published while a ban is committing waits for it and starts paused", async () => {
  const userId = await insertUser(pool);
  const linkId = newLinkId();
  const ban = await database.connect();
  const publication = await database.connect();
  try {
    const { rows } = await publication.query<{ pid: number }>("select pg_backend_pid() as pid");
    await ban.query("begin");
    await ban.query('update "user" set banned = true where id = $1', [userId]);
    const published = publication.query(PUBLISH, [linkId, userId]);
    for (let waiting = false; !waiting;) {
      const lock = await pool.query<{ waiting: boolean }>(
        "select cardinality(pg_blocking_pids($1)) > 0 as waiting",
        [rows[0].pid],
      );
      waiting = lock.rows[0].waiting;
    }
    await ban.query("commit");
    await published;
  } finally {
    ban.release();
    publication.release();
  }
  assert.deepEqual(await stateOf(linkId), { state: "paused", revision: 1 });
});

void test("giving up a verifying attempt undoes the link a minute after Gaming's deadline", async () => {
  const userId = await insertUser(pool);
  const commitBefore = new Date(Date.now() + 30_000);
  const direct = await insertAttempt(userId, "verifying", commitBefore);
  await pool.query("delete from gaming_link_attempt where link_id = $1", [direct]);
  const signedOut = await insertAttempt(userId, "verifying", commitBefore);
  await pool.query("delete from session where user_id = $1", [userId]);

  for (const linkId of [direct, signedOut]) {
    const intent = await intentOf(linkId);
    assert.equal(intent?.desired_state, "unlinked");
    assert.equal(intent?.next_attempt_at.getTime(), commitBefore.getTime() + 60_000);
    // Too late to publish it: Gaming is about to end this link.
    await assert.rejects(publish(userId, linkId), /gaming_link_ended/);
  }

  const pending = await insertAttempt(userId, "pending");
  await pool.query("delete from gaming_link_attempt where link_id = $1", [pending]);
  assert.equal(await intentOf(pending), undefined);
});

void test("deleting the attempt after publishing its link sends no unlink", async () => {
  const userId = await insertUser(pool);
  const linkId = await insertAttempt(userId, "verifying", new Date());
  const client = await database.connect();
  try {
    await client.query("begin");
    await client.query(PUBLISH, [linkId, userId]);
    await client.query("delete from gaming_link_attempt where link_id = $1", [linkId]);
    await client.query("commit");
  } finally {
    client.release();
  }
  assert.deepEqual(await stateOf(linkId), { state: "active", revision: 1 });

  // The same once Gaming has the settings and the intent row is gone.
  const delivered = await insertAttempt(userId, "verifying", new Date());
  await publish(userId, delivered);
  await pool.query("delete from gaming_sync_intent where link_id = $1", [delivered]);
  await pool.query("delete from gaming_link_attempt where link_id = $1", [delivered]);
  assert.equal(await intentOf(delivered), undefined);
});
