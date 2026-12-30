import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { purgeFaceit } from "../scripts/purge-faceit.js";
import { resolveMaintenanceEnvironment } from "../scripts/maintenance-environment.js";
import { PgTargetError, readPgEnvironments } from "../scripts/target.js";
import { insertPost, insertUser } from "./test-support.js";
import { createPgTestDatabase, pgTestUrl, type PgTestDatabase } from "./testing/index.js";

/** What the shutdown command removes, what it leaves, and when it refuses to. */

let database: PgTestDatabase;
before(async () => {
  database = await createPgTestDatabase();
});
after(async () => {
  await database.drop();
});
beforeEach(async () => {
  await database.pool.query('truncate table "user", gaming_sync_intent restart identity cascade');
});

const run = (apply: boolean, answer = "127.0.0.1") =>
  purgeFaceit({
    environment: "local",
    apply,
    target: {
      url: pgTestUrl(database.name),
      host: "127.0.0.1",
      database: database.name,
      direct: true,
    },
    confirm: () => Promise.resolve(answer),
  });

const column = async (query: string) =>
  (await database.pool.query<{ value: string }>(query)).rows.map(({ value }) => value);

/** A user with a link and a sign-in in progress at each of two providers, and a CS2 card on a post. */
async function seed() {
  const userId = await insertUser(database.pool);
  const postId = await insertPost(database.pool, { authorId: userId, content: "ace" });
  await database.pool.query(
    `insert into session (id, expires_at, token, updated_at, user_id)
     values ('session', now() + interval '1 day', 'token', now(), $1)`,
    [userId],
  );
  for (const provider of ["riot", "faceit"]) {
    await database.pool.query(
      `insert into user_gaming_account
         (link_id, user_id, provider, display_name, consented_at, consent_version)
       values ($1, $2, $3, 'Secret name', now(), 'test')`,
      [`${provider}-link-0001`, userId, provider],
    );
    await database.pool.query(
      `insert into gaming_link_attempt
         (link_id, user_id, session_id, provider, state_hash, provider_code_verifier, status,
          expires_at)
       values ($3, $2, 'session', $1, $1, 'verifier', 'verifying', now() + interval '10 minutes')`,
      [provider, userId, `${provider}-begun-001`],
    );
  }
  await database.pool.query(
    `insert into post_match_card (post_id, link_id, version, game, match_id, match_started_at, card)
     values ($1, 'faceit-link-0001', 2, 'cs2', '1-abc', now(), '{}')`,
    [postId],
  );
  return postId;
}

const countsOf = (attempts: number, links: number, cards: number) =>
  `FACEIT sign-ins in progress: ${attempts}\nFACEIT linked accounts: ${links}\nCS2 matches in posts: ${cards}`;

void test("it only counts without --apply, and names nobody", async () => {
  await seed();
  assert.deepEqual(await run(false), {
    report: `${countsOf(1, 1, 1)}\nNothing was changed. Add --apply to delete them.`,
    isComplete: true,
  });
  assert.equal((await column("select link_id as value from user_gaming_account")).length, 2);
});

void test("it removes all of FACEIT and tells Gaming, keeps the post and every other provider", async () => {
  const postId = await seed();
  assert.deepEqual(await run(true), {
    report: `Deleted.\nFACEIT sign-ins in progress: 1\nFACEIT linked accounts: 1\nLeft.\n${countsOf(0, 0, 0)}`,
    isComplete: true,
  });
  assert.deepEqual(await column("select provider as value from user_gaming_account"), ["riot"]);
  assert.deepEqual(await column("select provider as value from gaming_link_attempt"), ["riot"]);
  assert.deepEqual(await column("select post_id as value from post_match_card"), []);
  assert.deepEqual(await column("select id as value from post"), [postId]);
  assert.deepEqual(
    await column(
      `select link_id as value from gaming_sync_intent where desired_state = 'unlinked' order by 1`,
    ),
    ["faceit-begun-001", "faceit-link-0001"],
  );
  // A second run, as after a restored backup, finds nothing.
  assert.match(
    (await run(true)).report,
    /^Deleted\.\nFACEIT sign-ins in progress: 0\nFACEIT linked accounts: 0\n/,
  );
});

void test("the command fails when something is left, as when a sign-in begins meanwhile", async () => {
  await seed();
  const command = () =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("../scripts/purge-faceit.ts", import.meta.url)),
        "--environment=local",
        "--apply",
      ],
      {
        env: { ...process.env, DATABASE_URL: pgTestUrl(database.name) },
        input: "127.0.0.1\n",
        encoding: "utf8",
      },
    );
  // The attempts are deleted first, so one that comes while the links go is missed.
  await database.pool.query(`
    create function begin_faceit() returns trigger language plpgsql as $$ begin
      insert into gaming_link_attempt
        (link_id, user_id, session_id, provider, state_hash, provider_code_verifier, status, expires_at)
      values ('faceit-begun-002', old.user_id, 'session', 'faceit', 'late', 'verifier', 'verifying', now());
      return null;
    end $$;
    create trigger begin_faceit after delete on user_gaming_account
      for each row when (old.provider = 'faceit') execute function begin_faceit()`);
  try {
    const first = command();
    assert.match(first.stdout, /Left\.\nFACEIT sign-ins in progress: 1\n[^]*Not finished\./);
    assert.equal(first.status, 1);
  } finally {
    await database.pool.query("drop function begin_faceit cascade");
  }
  assert.equal(command().status, 0);
});

void test("it changes nothing after another answer, or on another environment's database", async () => {
  await seed();
  await assert.rejects(run(true, "yes"), PgTargetError);
  const { preview, production } = readPgEnvironments();
  // A login of preview's branch on the shared host, given for production. Refused before it connects.
  const url = `postgresql://role.${preview.branch}:unused@${production.host}/postgres`;
  const target = { url, host: production.host, database: "postgres", direct: true };
  await assert.rejects(
    purgeFaceit({ environment: "production", apply: true, target }),
    PgTargetError,
  );
  await assert.rejects(purgeFaceit({ environment: "local", apply: true, target }), PgTargetError);
  assert.throws(() => resolveMaintenanceEnvironment("production", false), /require --remote/);
  assert.equal((await column("select link_id as value from user_gaming_account")).length, 2);
});
