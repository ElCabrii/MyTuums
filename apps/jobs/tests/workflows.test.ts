import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as LocalResponse, type WorkerdStructuredLog } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { R2Bucket, Workflow, WorkflowInstance } from "@cloudflare/workers-types";
import { createR2Storage } from "@my-tuums/api/r2-storage";
import { createAppealTokenSigner } from "@my-tuums/api/cloudflare-jobs";
import {
  createPgAppRole,
  createPgTestDatabase,
  type PgAppRole,
  type PgTestDatabase,
} from "@my-tuums/db/testing";

/**
 * The Workflow suite: the real bundle, the real Workflow engine and a real
 * local Postgres through nodejs_compat, one shared runtime and database for
 * the whole file. Only setup and seeding use SQL; every expected value is unchanged. The suite
 * skips when nothing is listening on the Postgres admin port.
 */

const appsJobs = fileURLToPath(new URL("..", import.meta.url));
const adminUrl = new URL(
  process.env.PG_TEST_ADMIN_URL ?? "postgres://mytuums:mytuums_local_only@127.0.0.1:55432/postgres",
);

function listening(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(Number(adminUrl.port || "5432"), adminUrl.hostname);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const reachable = await listening();

// Wrangler needs a config file on disk; write a minimal one per entry.
async function buildEntry(name: string, entry: string): Promise<string> {
  const outDir = join(tmpdir(), `mytuums-pg-jobs-${name}-${randomUUID()}`);
  try {
    await mkdir(outDir, { recursive: true });
    const config = join(outDir, "wrangler.jsonc");
    await writeFile(
      config,
      JSON.stringify({
        name: `pg-jobs-${name}-test`,
        main: entry,
        compatibility_date: "2026-12-08",
        compatibility_flags: ["nodejs_compat"],
      }),
    );
    execFileSync(
      "pnpm",
      ["exec", "wrangler", "deploy", "--dry-run", "--outdir", outDir, "--config", config],
      { cwd: appsJobs, stdio: "pipe", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
    );
    return await readFile(join(outDir, `${name}.js`), "utf8");
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

const bundle = reachable
  ? await buildEntry("index", fileURLToPath(new URL("../src/index.ts", import.meta.url)))
  : "";
const streamFixture = reachable
  ? await buildEntry(
      "pg-stream-fixture",
      fileURLToPath(new URL("./pg-stream-fixture.ts", import.meta.url)),
    )
  : "";

// Failing duties must surface immediately instead of waiting out production
// retry delays; only the retry policy changes. The translation model cannot
// cross RPC with an AbortSignal at this compatibility date, so it is adapted
// in process — the real Workflow is preserved.
const jobsFixture = `
import {
  GameSyncWorkflow as CatalogWorkflow,
  MaintenanceWorkflow as BaseMaintenance,
  VideoWorkflow as BaseVideo,
} from "./jobs.js";
export { default } from "./jobs.js";
// One retry with no delay and a one-second wait keep an outage test fast;
// the step names and loop are the real Workflow's.
export class VideoWorkflow extends BaseVideo {
  run(event, step) {
    const quick = {
      do: (name, ...rest) => {
        const callback = rest.pop();
        return step.do(name, { ...rest[0], retries: { limit: 1, delay: 0 } }, callback);
      },
      sleep: (name) => step.sleep(name, "1 second"),
    };
    return super.run(event, quick);
  }
}
export class MaintenanceWorkflow extends BaseMaintenance {
  run(event, step) {
    const { contentErasure = "on" } = event.payload;
    this.env = { ...this.env, CONTENT_ERASURE: contentErasure };
    const immediate = {
      do: (name, ...rest) => {
        const callback = rest.pop();
        // The gaming link check is the one whose retry is tested.
        const limit = /^(list-gaming-links|check-gaming-settings)-/.test(name) ? 1 : 0;
        return step.do(name, { ...rest[0], retries: { limit, delay: 0 } }, callback);
      },
    };
    return super.run(event, immediate);
  }
}
export class GameSyncWorkflow extends CatalogWorkflow {
  constructor(ctx, env) {
    super(ctx, { ...env, AI: { run: (model, input) => env.AI.run(model, input) } });
  }
}
`;

const appealSecret = "synthetic-appeal-secret-at-least-32-characters";

let runtime: Miniflare | undefined;
const logs: WorkerdStructuredLog[] = [];
let database: PgTestDatabase | undefined;
let appRole: PgAppRole | undefined;
let workflows: {
  MEDIA: R2Bucket;
  VIDEO_WORKFLOW: Workflow<{ entityId: string }>;
  MAINTENANCE_WORKFLOW: Workflow<{ entityId: string; contentErasure?: string }>;
  GAME_SYNC_WORKFLOW: Workflow<{ entityId: string }>;
};

if (reachable) {
  database = await createPgTestDatabase();
  // The fixture's caption/mail tables, created before the app role so its
  // grants cover them.
  await database.pool.query(
    "create table test_caption (uid text primary key, language text, body text)",
  );
  await database.pool.query("create table test_email (recipient text, subject text, body text)");
  await database.pool.query(
    "create table test_stream_outage (uid text primary key, remaining int not null)",
  );
  await database.pool.query("create table test_unlink (link_id text, deadline timestamptz)");
  appRole = await createPgAppRole(database);
  const mediaBucket = `mytuums_${randomUUID()}_test`;
  runtime = new Miniflare({
    unsafeTriggerHandlers: true,
    handleStructuredLogs: (log) => {
      logs.push(log);
    },
    workers: [
      {
        config: {
          name: "jobs",
          compatibilityDate: "2026-12-08",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": { type: "esm", contents: jobsFixture },
              "jobs.js": { type: "esm", contents: bundle },
            },
          },
          env: {
            DATABASE_URL: { type: "json", value: appRole.url },
            MEDIA: { type: "r2", name: mediaBucket, jurisdiction: "eu" },
            STREAM: { type: "worker", worker: "stream-fixture" },
            EMAIL: { type: "worker", worker: "stream-fixture" },
            AI: { type: "worker", worker: "stream-fixture" },
            GAMING_API: {
              type: "worker",
              worker: "stream-fixture",
              exportName: "GamingFixture",
            },
            GAME_TRANSLATION_ENABLED: { type: "json", value: "true" },
            WEB_ORIGIN: { type: "json", value: "https://preview.mytuums.com" },
            EMAIL_FROM: { type: "json", value: "noreply@mytuums.com" },
            APPEAL_TOKEN_SECRET: { type: "json", value: appealSecret },
            STREAM_NAMESPACE: { type: "json", value: "mytuums-test" },
            CLOUDFLARE_ACCOUNT_ID: { type: "json", value: "a".repeat(32) },
            STREAM_API_TOKEN: { type: "json", value: "synthetic-test-token" },
            IGDB_CLIENT_ID: { type: "json", value: "synthetic-client" },
            IGDB_CLIENT_SECRET: { type: "json", value: "synthetic-secret" },
            VIDEO_WORKFLOW: {
              type: "workflow",
              name: "video-test",
              worker: "jobs",
              exportName: "VideoWorkflow",
            },
            MAINTENANCE_WORKFLOW: {
              type: "workflow",
              name: "maintenance-test",
              worker: "jobs",
              exportName: "MaintenanceWorkflow",
            },
            GAME_SYNC_WORKFLOW: {
              type: "workflow",
              name: "games-test",
              worker: "jobs",
              exportName: "GameSyncWorkflow",
            },
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            async handler(request) {
              const url = new URL(request.url);
              if (url.hostname === "id.twitch.tv")
                return LocalResponse.json({ access_token: "synthetic-token", expires_in: 3600 });
              if (url.hostname === "api.twitch.tv") {
                const offset = Number(url.searchParams.get("after") ?? 0);
                return LocalResponse.json({
                  data: Array.from({ length: 100 }, (_, index) => ({
                    id: String(offset + index + 1),
                    name: `Game ${offset + index + 1}`,
                    box_art_url: "",
                    igdb_id: String(offset + index + 1),
                  })),
                  pagination: offset < 900 ? { cursor: String(offset + 100) } : {},
                });
              }
              if (url.hostname === "images.igdb.com")
                return new LocalResponse(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0, 16]), {
                  headers: { "content-type": "image/jpeg" },
                });
              if (url.hostname === "api.igdb.com") {
                const query = await request.text();
                if (url.pathname === "/v4/popularity_primitives") {
                  const offset = Number(/offset (\d+)/.exec(query)?.[1] ?? 0);
                  return LocalResponse.json(
                    Array.from({ length: 500 }, (_, index) => ({ game_id: 1001 + offset + index })),
                  );
                }
                const ids = /where id = \(([^)]+)\)/.exec(query)?.[1];
                return LocalResponse.json(
                  ids
                    ? ids
                        .split(",")
                        .map(Number)
                        .map((id) => ({
                          id,
                          name: `Game ${id}`,
                          slug: `game-${id}`,
                          summary:
                            id === 1
                              ? "Explore a fantasy world."
                              : id === 2
                                ? "A failed description."
                                : null,
                          genres: [],
                          platforms: [],
                          cover: id === 1 ? { image_id: "cover1" } : null,
                        }))
                    : Array.from({ length: 100 }, (_, index) => ({ id: 5001 + index })),
                );
              }
              // Fail closed: the test has no route to the external network.
              return new LocalResponse(null, { status: 502 });
            },
          },
        },
      },
      {
        config: {
          name: "stream-fixture",
          compatibilityDate: "2026-12-08",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: streamFixture } },
          },
          env: { DATABASE_URL: { type: "json", value: appRole.url } },
        },
      },
    ],
  });
}

afterAll(async () => {
  await runtime?.dispose();
  if (database) await database.drop();
  if (appRole) await appRole.drop();
});

beforeAll(async () => {
  if (!reachable || !runtime || !database) return;
  await runtime.ready;
  // The hosted-entry identity check: the database and bucket must both say preview.
  await database.pool.query(
    `insert into environment_identity (id, environment) values (true, 'preview')
     on conflict (id) do update set environment = excluded.environment`,
  );
  const media = await runtime.getR2Bucket("MEDIA", "jobs");
  await media.put("environment.json", JSON.stringify({ environment: "preview" }));
  workflows = await runtime.getBindings<{
    MEDIA: R2Bucket;
    VIDEO_WORKFLOW: Workflow<{ entityId: string }>;
    MAINTENANCE_WORKFLOW: Workflow<{ entityId: string; contentErasure?: string }>;
    GAME_SYNC_WORKFLOW: Workflow<{ entityId: string }>;
  }>("jobs");
});

const pool = () => database!.pool;
async function rows<T>(text: string, values?: unknown[]): Promise<T[]> {
  // SAFETY: every caller passes the concrete row shape of its own query; pg's
  // generic is bypassed so the anti-slop rules keep a concrete value type.
  return (await pool().query(text, values)).rows as T[];
}

/** Waits for one logged event that holds every part. Structured logs arrive as printed objects. */
async function logged(...parts: string[]) {
  await expect
    .poll(() => logs.some(({ message }) => parts.every((part) => message.includes(part))), {
      message: parts.join(", "),
    })
    .toBe(true);
}

async function ended(instance: WorkflowInstance, status: "complete" | "errored") {
  await expect.poll(async () => (await instance.status()).status, { timeout: 20_000 }).toBe(status);
  return instance.status();
}
const completed = (instance: WorkflowInstance) => ended(instance, "complete");

describe.skipIf(!reachable)("Postgres Workflows in workerd", () => {
  it("recovers a committed moderation notice through the maintenance Workflow", async () => {
    const userId = randomUUID();
    const sourceId = randomUUID();
    const recipient = `${userId}@example.test`;
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, $3, true)`,
      [userId, recipient, "Synthetic mail recipient"],
    );
    await pool().query(
      `insert into moderation_email (id, source_id, user_id, locale, content)
       values ($1, $2, $3, 'fr', $4::jsonb)`,
      [
        randomUUID(),
        sourceId,
        userId,
        JSON.stringify({
          kind: "post_removed",
          postText: "Synthetic committed post",
          attachmentCount: 0,
          reason: "spam",
        }),
      ],
    );
    const id = `recover-${Date.now()}`;
    const instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
    expect((await completed(instance)).output).toEqual({ jobId: id });
    const messages = await rows<{ subject: string; body: string }>(
      "select subject, body from test_email where recipient = $1",
      [recipient],
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toContain("Synthetic committed post");
    expect(messages[0].body).toContain("Votre publication");
    expect(messages[0].body).toContain("https://preview.mytuums.com/appeal?token=");
    const capability = /\/appeal\?token=([A-Za-z0-9_.-]+)/.exec(messages[0].body)?.[1];
    expect(capability).toBeDefined();
    expect(await createAppealTokenSigner(appealSecret).verify(capability!)).toMatchObject({
      actionId: sourceId,
      userId,
      purpose: "appeal",
    });
    expect(await rows("select * from moderation_email where user_id = $1", [userId])).toEqual([]);
    await instance.restart();
    await completed(instance);
    expect(
      (
        await rows<{ count: number }>(
          "select count(*)::int as count from test_email where recipient = $1",
          [recipient],
        )
      )[0]?.count,
    ).toBe(1);
  }, 30_000);

  it("purges accounts past their grace period and sends the reminder once through the maintenance Workflow", async () => {
    const overdue = randomUUID();
    const warned = randomUUID();
    const waiting = randomUUID();
    const day = 24 * 60 * 60 * 1000;
    for (const [id, scheduledIn] of [
      [overdue, -1],
      [warned, 2],
      [waiting, 20],
    ] as const) {
      await pool().query(
        `insert into "user" (id, email, name, email_verified, locale_preference,
           deletion_requested_at, deletion_scheduled_for)
         values ($1, $2, 'Synthetic leaving account', true, 'fr', $3, $4)`,
        [
          id,
          `${id}@example.test`,
          new Date(Date.now() + (scheduledIn - 30) * day),
          new Date(Date.now() + scheduledIn * day),
        ],
      );
    }
    const linkId = "AbCdEfGh01234567";
    await pool().query(
      `insert into user_gaming_account
         (link_id, user_id, provider, display_name, consented_at, consent_version)
       values ($1, $2, 'steam', 'Synthetic player', now(), 'test')`,
      [linkId, overdue],
    );
    const id = `recover-${Date.now()}`;
    const instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
    expect((await completed(instance)).output).toEqual({ jobId: id });

    expect(
      await rows<{ id: string }>(`select id from "user" where id = any($1)`, [
        [overdue, warned, waiting],
      ]),
    ).toEqual(expect.arrayContaining([{ id: warned }, { id: waiting }]));
    expect(await rows(`select id from "user" where id = $1`, [overdue])).toEqual([]);
    // The same run tells Gaming to delete the purged account's data, over the real binding.
    expect(await rows("select link_id from test_unlink")).toEqual([{ link_id: linkId }]);
    expect(await rows("select link_id from gaming_sync_intent")).toEqual([]);
    await logged("gaming_intents_delivered", "stuckAttemptsCleaned");
    const mail = await rows<{ recipient: string; subject: string; body: string }>(
      "select recipient, subject, body from test_email where recipient like $1",
      ["%@example.test"],
    );
    const reminders = mail.filter((message) => message.recipient === `${warned}@example.test`);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.subject).toBe("Votre compte MyTuums sera bientôt supprimé");
    expect(reminders[0]?.body).toContain("https://preview.mytuums.com/login");

    await instance.restart();
    await completed(instance);
    expect(
      (
        await rows<{ count: number }>(
          "select count(*)::int as count from test_email where recipient = $1",
          [`${warned}@example.test`],
        )
      )[0]?.count,
    ).toBe(1);
  }, 30_000);

  it("still fails the run for an account it could not purge when the engine replays it", async () => {
    const stuck = randomUUID();
    await pool().query(
      `insert into "user" (id, email, name, email_verified, deletion_requested_at,
         deletion_scheduled_for)
       values ($1, $2, 'Synthetic stuck account', true, now() - interval '31 days',
         now() - interval '1 day')`,
      [stuck, `${stuck}@example.test`],
    );
    await pool().query(`create function refuse_purge() returns trigger language plpgsql as
      $$ begin raise exception 'stuck account'; end $$`);
    await pool().query(`create trigger refuse_purge before delete on "user"
      for each row execute function refuse_purge()`);
    const id = `recover-${Date.now()}`;
    const instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
    const failure = "Maintenance duties failed: purge-deleted-accounts.";
    expect((await ended(instance, "errored")).error?.message).toBe(failure);
    await logged("account_purge_failed");

    // The account could go now, but the engine hands the purge's saved result
    // back without running it again: the account stays, and so must the failure.
    await pool().query("drop function refuse_purge() cascade");
    await instance.restart({ from: { name: "deliver-gaming-intents" } });
    expect((await ended(instance, "errored")).error?.message).toBe(failure);
    expect(await rows(`delete from "user" where id = $1 returning id`, [stuck])).toHaveLength(1);
  }, 60_000);

  it("executes the bundled video Workflow against Postgres and a native stream through RPC", async () => {
    const authorId = randomUUID();
    const id = randomUUID();
    const postId = randomUUID();
    const caption = "WEBVTT\n\n00:00.000 --> 00:01.000\nPrivate caption body";
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, $3, true)`,
      [authorId, `${authorId}@example.test`, "Synthetic author"],
    );
    await pool().query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, $3, $4, $5)`,
      [
        id,
        authorId,
        `mytuums-test:${id}`,
        id.replaceAll("-", ""),
        new Date(Date.now() + 1_800_000),
      ],
    );
    await pool().query(
      `insert into video_submission (video_id, author_id, post_id, content, is_private, caption, caption_language)
       values ($1, $2, $3, $4, true, $5, 'en')`,
      [id, authorId, postId, "Private workflow post", caption],
    );
    const instance = await workflows.VIDEO_WORKFLOW.create({
      id: `video-${id}`,
      params: { entityId: id },
    });
    expect((await completed(instance)).output).toEqual({ videoId: id });
    expect(
      await rows<{ content: string; is_private: boolean }>("select content, is_private from post"),
    ).toMatchObject([{ content: "Private workflow post", is_private: true }]);
    const videoRow = (
      await rows<{ state: string; post_id: string | null }>(
        "select state, post_id from video where id = $1",
        [id],
      )
    )[0];
    expect(videoRow).toMatchObject({ state: "published", post_id: postId });
    expect(await rows<{ id: string }>("select id from post where id = $1", [postId])).toMatchObject(
      [{ id: postId }],
    );
    expect(await rows("select * from video_submission")).toHaveLength(0);
    // The caption rows are read with plain SQL.
    expect(
      await rows<{ language: string; body: string }>("select language, body from test_caption"),
    ).toMatchObject([{ language: "en", body: caption }]);
  }, 30_000);

  it("keeps a video alive through a Stream outage longer than one poll's retries", async () => {
    const authorId = randomUUID();
    const id = randomUUID();
    const postId = randomUUID();
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, $3, true)`,
      [authorId, `${authorId}@example.test`, "Synthetic outage author"],
    );
    await pool().query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, $3, $4, $5)`,
      [
        id,
        authorId,
        `mytuums-test:${id}`,
        id.replaceAll("-", ""),
        new Date(Date.now() + 1_800_000),
      ],
    );
    await pool().query(
      `insert into video_submission (video_id, author_id, post_id, content, is_private)
       values ($1, $2, $3, 'Outage post', true)`,
      [id, authorId, postId],
    );
    // Both attempts of the first poll fail; the second poll succeeds.
    await pool().query("insert into test_stream_outage (uid, remaining) values ($1, 2)", [
      id.replaceAll("-", ""),
    ]);
    const instance = await workflows.VIDEO_WORKFLOW.create({
      id: `video-${id}`,
      params: { entityId: id },
    });
    expect((await completed(instance)).output).toEqual({ videoId: id });
    expect(
      await rows<{ state: string }>("select state from video where id = $1", [id]),
    ).toMatchObject([{ state: "published" }]);
    expect(await rows("select id from post where id = $1", [postId])).toHaveLength(1);
    expect(await rows("select * from notification where video_id = $1", [id])).toHaveLength(0);
  }, 30_000);

  it("executes bounded pruning without deleting moderation notices", async () => {
    const authorId = randomUUID();
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, $3, true)`,
      [authorId, `${authorId}@example.test`, "Synthetic recipient"],
    );
    await pool().query(
      `insert into notification (id, recipient_id, type, video_id, created_at)
       select value, $1, 'video_failed', value, to_timestamp(0) from json_array_elements_text($2::json)`,
      [authorId, JSON.stringify(Array.from({ length: 5_001 }, () => randomUUID()))],
    );
    const [action] = await rows<{ id: string }>(
      `insert into moderation_action (id, action, actor_id, target_type, target_id, reason, details)
       values ($1, 'user_banned', $2, 'user', $3, 'Synthetic moderation', '{}'::jsonb) returning id`,
      [randomUUID(), authorId, authorId],
    );
    await pool().query(
      `insert into notification (id, recipient_id, type, action_id, created_at)
       values ($1, $2, 'moderation', $3, to_timestamp(0))`,
      [randomUUID(), authorId, action.id],
    );
    const id = `prune-${Date.now()}-0`;
    const instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
    expect((await completed(instance)).output).toEqual({ jobId: id });
    expect(await rows<{ type: string }>("select type from notification")).toMatchObject([
      { type: "moderation" },
    ]);
  }, 30_000);

  it("prunes moderation records twelve months after their decision, never an open case", async () => {
    const [reporter, subject] = [randomUUID(), randomUUID()];
    for (const id of [reporter, subject]) {
      await pool().query(
        `insert into "user" (id, email, name, email_verified) values ($1, $2, 'Synthetic', true)`,
        [id, `${id}@example.test`],
      );
    }
    const old = "now() - interval '13 months'";
    for (const [target, resolved] of [
      ["resolved-old", old],
      ["resolved-recent", "now() - interval '2 months'"],
      ["unresolved-old", "null"],
    ] as const) {
      await pool().query(
        `insert into report (reporter_id, target_type, target_id, reason, snapshot_text, created_at, resolved_at)
         values ($1, 'post', $2, 'spam', 'evidence', ${old}, ${resolved})`,
        [reporter, target],
      );
    }
    const [closed, contested] = [randomUUID(), randomUUID()];
    for (const id of [closed, contested]) {
      await pool().query(
        `insert into moderation_action (id, action, actor_id, target_type, target_id, details, created_at)
         values ($1, 'post_removed', $2, 'post', $3, '{}'::jsonb, ${old})`,
        [id, reporter, id],
      );
    }
    await pool().query(
      `insert into appeal (id, action_id, appellant_id, token_nonce, reason, status)
       values ($1, $2, $3, $1, 'Please look again', 'open')`,
      [randomUUID(), contested, subject],
    );
    const id = `prune-${Date.now()}-0`;
    const instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
    expect((await completed(instance)).output).toEqual({ jobId: id });
    expect(
      (await rows<{ target_id: string }>("select target_id from report order by target_id")).map(
        (row) => row.target_id,
      ),
    ).toEqual(["resolved-recent", "unresolved-old"]);
    expect(
      (
        await rows<{ id: string }>("select id from moderation_action where id = any($1)", [
          [closed, contested],
        ])
      ).map((row) => row.id),
    ).toEqual([contested]);
  }, 30_000);

  it("erases deleted content, empty groups and old logins only while CONTENT_ERASURE is on", async () => {
    const [author, follower, gone, groupId] = Array.from({ length: 4 }, () => randomUUID());
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values
         ($1, $2, 'Synthetic', true), ($3, $4, 'Synthetic', true)`,
      [author, `${author}@example.test`, follower, `${follower}@example.test`],
    );
    await pool().query(
      `insert into post (id, author_id, content, deleted_at)
       values ($1, $2, 'deleted words', now() - interval '31 days')`,
      [gone, author],
    );
    await pool().query(
      `insert into conversation (id, kind, name, last_message_at)
       values ($1, 'group', 'Empty', now() - interval '31 days')`,
      [groupId],
    );
    await pool().query(
      `insert into session (id, token, user_id, expires_at)
       values ($1, $1, $2, now() - interval '13 months')`,
      [randomUUID(), author],
    );
    await pool().query(
      `insert into notification (id, recipient_id, actor_id, type, created_at)
       values ($1, $2, $3, 'follow', now() - interval '91 days')`,
      [randomUUID(), author, follower],
    );
    await pool().query(
      `insert into user_gaming_account
         (link_id, user_id, provider, display_name, consented_at, consent_version)
       values ('RiotPlayer000001', $1, 'riot', 'Synthetic player', now(), 'test')`,
      [author],
    );
    const [oldMatch, newMatch] = [randomUUID(), randomUUID()];
    await pool().query(
      `insert into post (id, author_id, content) values ($1, $3, 'old'), ($2, $3, 'new')`,
      [oldMatch, newMatch, author],
    );
    // Both posted now: the date of the match decides.
    await pool().query(
      `insert into post_match_card (post_id, link_id, version, game, match_id, match_started_at, card)
       values ($1, 'RiotPlayer000001', 1, 'lol', 'EUW1_1', now() - interval '13 months 1 day', '{}'),
         ($2, 'RiotPlayer000001', 1, 'lol', 'EUW1_2', now() - interval '12 months', '{}')`,
      [oldMatch, newMatch],
    );
    const link = `https://example.test/${randomUUID()}`;
    await pool().query(
      `insert into link_card (id, url, domain, title, image_media_path, fetched_at)
       values ($1, $2, 'example.test', 'Old card', '/media/link-cards/old.webp',
         now() - interval '91 days')`,
      [randomUUID(), link],
    );
    const start = Date.now();
    const prune = (contentErasure: string, offset: number) => {
      const id = `prune-${start + offset}-0`;
      return workflows.MAINTENANCE_WORKFLOW.create({
        id,
        params: { entityId: id, contentErasure },
      });
    };
    const left = async () => {
      const [counts] = await rows<Record<string, number>>(
        `select (select count(*)::int from post where id = $1 and content <> '') as posts,
           (select count(*)::int from conversation where id = $2) as groups,
           (select count(*)::int from session where user_id = $3) as logins,
           (select count(*)::int from notification where recipient_id = $3) as notifications,
           (select count(*)::int from link_card where url = $4) as cards,
           (select count(*)::int from post_match_card) as matches,
           (select count(*)::int from media_intent where scope = 'link:' || $4) as images`,
        [gone, groupId, author, link],
      );
      return counts;
    };

    await ended(await prune("Off", 0), "errored");
    const erasable = { posts: 1, groups: 1, logins: 1 };
    expect(await left()).toEqual({
      ...erasable,
      notifications: 1,
      cards: 1,
      matches: 2,
      images: 0,
    });
    // Off holds back the erasures alone: the other pruning still runs.
    await completed(await prune("off", 1));
    const pruned = { notifications: 0, cards: 0, matches: 1, images: 1 };
    expect(await left()).toEqual({ ...erasable, ...pruned });
    expect(await rows("select post_id from post_match_card")).toEqual([{ post_id: newMatch }]);
    await completed(await prune("on", 2));
    expect(await left()).toEqual({ posts: 0, groups: 0, logins: 0, ...pruned });
    // The gaming check below reads every link.
    await pool().query("delete from user_gaming_account where user_id = $1", [author]);
    await pool().query("delete from gaming_sync_intent");
  }, 60_000);

  it("erases everything people deleted even while the link-card sweep keeps failing", async () => {
    const author = randomUUID();
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, 'Synthetic', true)`,
      [author, `${author}@example.test`],
    );
    // More than one batch, so the first failure must not come before the second one.
    await pool().query(
      `insert into post (id, author_id, content, deleted_at)
       select gen_random_uuid(), $1, 'deleted words', now() - interval '31 days'
       from generate_series(1, 1001)`,
      [author],
    );
    await pool().query(
      `insert into link_card (id, url, fetched_at) values ($1, $2, now() - interval '91 days')`,
      [randomUUID(), `https://example.test/${randomUUID()}`],
    );
    await pool().query(
      `create function refuse_card_delete() returns trigger language plpgsql
       as $$ begin raise exception 'synthetic failure'; end $$`,
    );
    await pool().query(
      `create trigger refuse_card_delete before delete on link_card
       for each row execute function refuse_card_delete()`,
    );
    try {
      const id = `prune-${Date.now()}-0`;
      await ended(
        await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } }),
        "errored",
      );
      expect(
        await rows("select id from post where author_id = $1 and content <> ''", [author]),
      ).toEqual([]);
    } finally {
      await pool().query("drop function refuse_card_delete() cascade");
    }
  }, 60_000);

  it("does not expose an HTTP handler", async () => {
    const worker = await runtime!.getWorker("jobs");
    await expect(worker.fetch("https://jobs.test/")).rejects.toThrow("does not export a fetch()");
  });

  it("runs the daily 5,000-game catalog Workflow with private R2 covers and skips replay", async () => {
    const midnight = new Date("2026-09-15T00:00:00.000Z");
    const id = `games-${midnight.getTime()}`;
    const worker = await runtime!.getWorker("jobs");
    expect(await worker.scheduled({ scheduledTime: midnight, cron: "* * * * *" })).toMatchObject({
      outcome: "ok",
    });
    // The inventory and the pruning are not due yet.
    expect(await rows("select id from job_intent order by id")).toEqual([
      { id },
      { id: `recover-${midnight.getTime()}` },
    ]);
    const instance = await workflows.GAME_SYNC_WORKFLOW.get(id);
    expect((await completed(instance)).output).toMatchObject({
      status: "published",
      selected: 5000,
      newGames: 5100,
      coversUploaded: 1,
      translations: { translated: 1, failed: 1, hasMore: false },
    });
    const [cover] = await rows<{ path: string | null }>(
      "select cover_media_path as path from game where igdb_id = 1",
    );
    expect(cover.path).not.toBeNull();
    const stored = await createR2Storage(workflows.MEDIA).get(cover.path!.slice("/media/".length));
    expect(stored).toMatchObject({
      contentType: "image/jpeg",
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0, 16]),
    });
    const [snapshot] = await rows("select * from game_catalog_lease");
    expect(
      await rows("select game_id, locale, source_summary, summary from game_summary_translation"),
    ).toEqual([
      {
        game_id: 1,
        locale: "fr",
        source_summary: "Explore a fantasy world.",
        summary: "Explorez un monde fantastique.",
      },
    ]);
    await instance.restart();
    expect((await completed(instance)).output).toEqual({
      status: "current",
      translations: { translated: 0, failed: 1, hasMore: false },
    });
    expect(await rows("select * from game_catalog_lease")).toEqual([snapshot]);
  }, 300_000);

  it("runs Cron dispatch, deadline recovery and each daily job once, late if its minute was missed", async () => {
    const authorId = randomUUID();
    const id = randomUUID();
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, $3, true)`,
      [authorId, `${authorId}@example.test`, "Synthetic overdue author"],
    );
    await pool().query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, $3, $4, $5)`,
      [id, authorId, `mytuums-test:${id}`, id.replaceAll("-", ""), new Date(0)],
    );
    await pool().query(
      `insert into video_submission (video_id, author_id, post_id, content, is_private)
       values ($1, $2, $3, 'Overdue private submission', true)`,
      [id, authorId, randomUUID()],
    );
    await pool().query(`insert into job_intent (id, kind, entity_id) values ($1, 'video', $2)`, [
      `video-${id}`,
      id,
    ]);
    const hour = (value: number) => Date.UTC(2026, 8, 16, value);
    const worker = await runtime!.getWorker("jobs");
    const tick = async (time: number) =>
      expect(
        await worker.scheduled({ scheduledTime: new Date(time), cron: "* * * * *" }),
      ).toMatchObject({ outcome: "ok" });
    // The day's first tick: every job but the gaming check missed its own.
    await tick(hour(5));
    await completed(await workflows.VIDEO_WORKFLOW.get(`video-${id}`));
    await completed(await workflows.MAINTENANCE_WORKFLOW.get(`recover-${hour(5)}`));
    await completed(await workflows.GAME_SYNC_WORKFLOW.get(`games-${hour(0)}`));
    await completed(await workflows.MAINTENANCE_WORKFLOW.get(`inventory-${hour(3)}`));
    await completed(await workflows.MAINTENANCE_WORKFLOW.get(`prune-${hour(4)}-0`));
    await completed(await workflows.MAINTENANCE_WORKFLOW.get(`gaming-links-${hour(5)}`));
    await logged("jobs_cron_heartbeat", "mode: 'ok'", "dispatched: 6");
    await logged("workflow_completed", "workflow: 'video'");
    await logged("daily_job_completed", "job: 'prune'", "durationMs: ");
    // Both pages came over the real binding, and only counts are logged.
    await logged("gaming_links_reconciled", "outcome: 'complete'", "listed: 2", "orphans: 2");
    expect(JSON.stringify(logs)).not.toContain("OrphanOnPage");
    expect(
      await rows<{ state: string }>("select state from video where id = $1", [id]),
    ).toMatchObject([{ state: "failed" }]);
    expect(await rows("select * from notification where video_id = $1", [id])).toHaveLength(1);
    expect(await rows("select * from job_intent")).toHaveLength(6);
    await tick(hour(5));
    expect(await rows("select * from job_intent")).toHaveLength(0);
    // Later hours leave the jobs that ran alone.
    await tick(hour(6));
    expect(await rows("select id from job_intent")).toEqual([{ id: `recover-${hour(6)}` }]);
    await completed(await workflows.MAINTENANCE_WORKFLOW.get(`recover-${hour(6)}`));
    // A minute run, this one at the latest, has delivered the unlinks the check queued.
    expect(
      await rows(
        "select distinct link_id from test_unlink where link_id like 'Orphan%' order by link_id",
      ),
    ).toEqual([{ link_id: "OrphanOnPage0001" }, { link_id: "OrphanOnPage0002" }]);
  }, 300_000);

  it("ends an opted-out link, checks settings through a short outage, and ends quietly in a long one", async () => {
    const userId = randomUUID();
    const linkId = "BannedPlayer0001";
    await pool().query(
      `insert into "user" (id, email, name, email_verified, banned) values ($1, $2, $3, true, true)`,
      [userId, `${userId}@example.test`, "Synthetic banned player"],
    );
    await pool().query(
      `insert into user_gaming_account
         (link_id, user_id, provider, display_name, consented_at, consent_version)
       values ($1, $2, 'steam', 'Synthetic player', now(), 'test')`,
      [linkId, userId],
    );
    const [optedOut, postId] = ["OptedOutPlayer01", randomUUID()];
    await pool().query(
      `insert into user_gaming_account
         (link_id, user_id, provider, display_name, consented_at, consent_version)
       values ($1, $2, 'riot', 'Synthetic player', now(), 'test')`,
      [optedOut, userId],
    );
    await pool().query(`insert into post (id, author_id, content) values ($1, $2, 'a win')`, [
      postId,
      userId,
    ]);
    await pool().query(
      `insert into post_match_card (post_id, link_id, version, game, match_id, match_started_at, card)
       values ($1, $2, 1, 'lol', 'EUW1_1', now(), '{}')`,
      [postId, optedOut],
    );
    await pool().query("delete from gaming_sync_intent");
    const check = async (offset: number) => {
      logs.length = 0;
      const id = `gaming-links-${Date.now() + offset}`;
      await completed(
        await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } }),
      );
    };
    const intentOf = () =>
      rows("select desired_state, revision from gaming_sync_intent where link_id = $1", [linkId]);
    try {
      // More failures than the two tries of a step: its error crosses the engine as text only.
      await pool().query(
        "insert into test_stream_outage (uid, remaining) values ('updateLinkPreferences', 2)",
      );
      await check(0);
      await logged("gaming_links_reconciled", "outcome: 'unavailable'", "ended: 1", "checked: 0");
      await logged("daily_job_completed", "job: 'gaming-links'");
      expect(await intentOf()).toEqual([]);
      // The opt-out went through all the same, without an unlink sent back.
      expect(
        await rows(
          `select (select count(*)::int from post where id = $1) as posts,
             (select count(*)::int from post_match_card where post_id = $1) as cards,
             (select count(*)::int from user_gaming_account where link_id = $2) as links,
             (select count(*)::int from gaming_sync_intent where link_id = $2) as intents`,
          [postId, optedOut],
        ),
      ).toEqual([{ posts: 1, cards: 0, links: 0, intents: 0 }]);

      // One failure in each pass costs a retry and nothing else.
      await pool().query("delete from test_stream_outage where uid = 'updateLinkPreferences'");
      await pool().query(
        `insert into test_stream_outage (uid, remaining)
         values ('reconcileLinks', 1), ('updateLinkPreferences', 1)`,
      );
      await check(1);
      await logged("workflow_step_failed", "list-gaming-links-0", "GamingUnavailableError");
      await logged("gaming_links_reconciled", "outcome: 'complete'", "listed: 2", "outdated: 1");
      expect(await intentOf()).toEqual([{ desired_state: "paused", revision: 8 }]);
      expect(JSON.stringify(logs)).not.toMatch(/BannedPlayer|OrphanOnPage|OptedOutPlayer/);
    } finally {
      await pool().query(
        "delete from test_stream_outage where uid in ('reconcileLinks', 'updateLinkPreferences')",
      );
      await pool().query(`delete from "user" where id = $1`, [userId]);
    }
  }, 60_000);

  it("cleans R2 debt and reconciles orphans while retaining the live game cover", async () => {
    const storage = createR2Storage(workflows.MEDIA);
    await storage.put("games/90001-obsolete.jpg", new Uint8Array([1]), "image/jpeg");
    await storage.put("games/90002-orphan.jpg", new Uint8Array([2]), "image/jpeg");
    await pool().query(
      `insert into media_intent (id, scope, kind, paths, ready_at)
       values ($1, 'catalog', 'cleanup', $2::text[], to_timestamp(0))`,
      [randomUUID(), ["/media/games/90001-obsolete.jpg"]],
    );
    const id = `recover-${Date.now()}`;
    await completed(await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } }));
    expect(await storage.head("games/90001-obsolete.jpg")).toBeNull();
    expect(await storage.head("games/90002-orphan.jpg")).not.toBeNull();
    const inventory = `inventory-${Date.now()}`;
    await completed(
      await workflows.MAINTENANCE_WORKFLOW.create({
        id: inventory,
        params: { entityId: inventory },
      }),
    );
    expect(await storage.listByPrefix("games/")).toHaveLength(1);
  }, 30_000);

  it("ends the daily inventory failed, deleting nothing, when most objects look orphaned", async () => {
    const storage = createR2Storage(workflows.MEDIA);
    const keys = Array.from(
      { length: 25 },
      (_, index) =>
        `avatars/restored/${String(index).padStart(8, "0")}-1111-4111-8111-111111111111.webp`,
    );
    for (const key of keys) await storage.put(key, new Uint8Array([1]), "image/webp");
    const id = `inventory-${Date.now() + 1}`;
    const instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
    await expect
      .poll(async () => (await instance.status()).status, { timeout: 20_000 })
      .toBe("errored");
    expect(await storage.listByPrefix("avatars/restored/")).toHaveLength(25);
    await logged("daily_job_failed", "job: 'inventory'", "MediaReconcileRefusedError");
    await storage.removeMany(keys);
  }, 30_000);

  it("paginates R2 listings and deletes more than one provider batch", async () => {
    const storage = createR2Storage(workflows.MEDIA);
    for (let offset = 0; offset < 1001; offset += 50)
      await Promise.all(
        Array.from({ length: Math.min(50, 1001 - offset) }, (_, index) =>
          storage.put(`pagination/${offset + index}`, new Uint8Array([1]), "image/png"),
        ),
      );
    expect(await storage.listByPrefix("pagination/")).toHaveLength(1001);
    expect(await storage.removeByPrefix("pagination/")).toBe(1001);
    expect(await storage.listByPrefix("pagination/")).toEqual([]);
  }, 30_000);

  it("keeps running later minute duties when an early duty fails, then ends the instance errored", async () => {
    const authorId = randomUUID();
    const videoId = randomUUID();
    await pool().query(
      `insert into "user" (id, email, name, email_verified) values ($1, $2, $3, true)`,
      [authorId, `${authorId}@example.test`, "Synthetic overdue author"],
    );
    await pool().query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, $3, $4, $5)`,
      [videoId, authorId, `mytuums-test:${videoId}`, videoId.replaceAll("-", ""), new Date(0)],
    );
    await pool().query(
      `insert into video_submission (video_id, author_id, post_id, content, is_private)
       values ($1, $2, $3, 'Overdue private submission', true)`,
      [videoId, authorId, randomUUID()],
    );
    // One deadlock, which the transaction retry absorbs. A sequence survives the rollback.
    await pool().query(`
      create sequence deadlock_once_seq;
      create function deadlock_once() returns trigger language plpgsql security definer as $$
      begin
        if nextval('public.deadlock_once_seq') = 1 then
          raise exception 'deadlock detected' using errcode = '40P01';
        end if;
        return new;
      end $$;
      create trigger deadlock_once before update on video
        for each row when (new.id = '${videoId}') execute function deadlock_once();
    `);
    // The first two duties read this table; renaming it makes them fail.
    await pool().query("alter table moderation_email rename to moderation_email_offline");
    logs.length = 0;
    const id = `recover-${Date.now()}`;
    let instance: WorkflowInstance;
    try {
      instance = await workflows.MAINTENANCE_WORKFLOW.create({ id, params: { entityId: id } });
      await expect
        .poll(async () => (await instance.status()).status, { timeout: 20_000 })
        .toBe("errored");
    } finally {
      await pool().query(`
        alter table moderation_email_offline rename to moderation_email;
        drop trigger deadlock_once on video;
        drop function deadlock_once();
        drop sequence deadlock_once_seq;
      `);
    }
    expect(
      await rows<{ state: string }>("select state from video where id = $1", [videoId]),
    ).toMatchObject([{ state: "failed" }]);
    expect(await rows("select * from notification where video_id = $1", [videoId])).toHaveLength(1);
    await logged("workflow_step_failed", "step: 'clean-moderation-email'", "dbCode: '42P01'");
    await logged("db_query_failed", "level: 'error'", "dbCode: '42P01'");
    // A retried failure must not open a Workers Issue.
    await logged("db_query_failed", "level: 'warn'", "dbCode: '40P01'");
    expect(JSON.stringify(logs)).not.toMatch(/moderation_email\b|Overdue private/);
  }, 30_000);
});
