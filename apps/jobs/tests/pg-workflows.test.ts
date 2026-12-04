import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as LocalResponse } from "miniflare";
import { describe, expect, it } from "vitest";
import type { Workflow } from "@cloudflare/workers-types";

import { createPgTestDatabase } from "@my-tuums/db/pg/testing";

/**
 * The Postgres Workflow classes, run in workerd exactly like the D1 suite:
 * the real bundle, the real Workflow engine and a real local Postgres through
 * nodejs_compat. The test skips only when nothing is listening on 55432.
 */

const appsJobs = fileURLToPath(new URL("..", import.meta.url));
const adminUrl = new URL(
  process.env.PG_TEST_ADMIN_URL ?? "postgres://mytuums:mytuums_local_only@127.0.0.1:55432/postgres",
);
const databaseUrl = (name: string) => {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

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

const streamFixture = `
import { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
class Video extends RpcTarget {
  constructor(uid, creator) { super(); this.uid = uid; this.creator = creator; }
  async details() {
    return { id: this.uid, creator: this.creator, requireSignedURLs: true,
      uploaded: "2026-09-10T00:00:00Z", readyToStream: true,
      status: { state: "ready" }, duration: 6, input: { width: 640, height: 360 } };
  }
}
export default class StreamFixture extends WorkerEntrypoint {
  video(uid) { return new Video(uid, this.env.CREATOR); }
  async send(message) { return { messageId: "synthetic" }; }
  async run() { return { translated_text: "Traduit" }; }
}
`;

describe.skipIf(!reachable)("Postgres Workflows in workerd", () => {
  it("runs the video and maintenance Workflows against local Postgres", async () => {
    const outDir = join(tmpdir(), `mytuums-pg-jobs-${randomUUID()}`);
    execFileSync(
      "pnpm",
      [
        "exec",
        "wrangler",
        "deploy",
        "--dry-run",
        "--outdir",
        outDir,
        "--config",
        "wrangler.pg.jsonc",
      ],
      { cwd: appsJobs, stdio: "pipe" },
    );
    const bundle = await readFile(join(outDir, "pg.js"), "utf8");

    const database = await createPgTestDatabase();
    const mediaBucket = `mytuums_${randomUUID()}_test`;
    const author = randomUUID();
    const videoId = randomUUID();
    const postId = randomUUID();
    await database.pool.query(
      `insert into "user" (id, name, email, email_verified, username)
       values ($1, $1, $1 || '@example.test', true, $1)`,
      [author],
    );
    await database.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, $3, $4, now() + interval '30 minutes')`,
      [videoId, author, `mytuums-test:${videoId}`, videoId.replaceAll("-", "")],
    );
    await database.pool.query(
      `insert into video_submission (video_id, author_id, post_id, content, is_private)
       values ($1, $2, $3, 'From a Postgres Workflow', false)`,
      [videoId, author, postId],
    );
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            type: "worker",
            name: "pg-jobs",
            compatibilityDate: "2026-09-10",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "index.js",
              modules: { "index.js": { type: "esm", contents: bundle } },
            },
            env: {
              HYPERDRIVE: { type: "json", value: { connectionString: databaseUrl(database.name) } },
              MEDIA: { type: "r2", name: mediaBucket, jurisdiction: "eu" },
              STREAM: { type: "worker", worker: "stream-fixture" },
              EMAIL: { type: "worker", worker: "stream-fixture" },
              AI: { type: "worker", worker: "stream-fixture" },
              GAME_TRANSLATION_ENABLED: { type: "json", value: "false" },
              WEB_ORIGIN: { type: "json", value: "https://preview.mytuums.com" },
              EMAIL_FROM: { type: "json", value: "noreply@mytuums.com" },
              APPEAL_TOKEN_SECRET: {
                type: "json",
                value: "synthetic-appeal-secret-at-least-32-chars",
              },
              STREAM_NAMESPACE: { type: "json", value: "mytuums-test" },
              CLOUDFLARE_ACCOUNT_ID: { type: "json", value: "a".repeat(32) },
              STREAM_API_TOKEN: { type: "json", value: "synthetic-test-token" },
              IGDB_CLIENT_ID: { type: "json", value: "synthetic-client" },
              IGDB_CLIENT_SECRET: { type: "json", value: "synthetic-secret" },
              VIDEO_WORKFLOW: {
                type: "workflow",
                name: "video-pg-test",
                worker: "pg-jobs",
                exportName: "VideoWorkflow",
              },
              MAINTENANCE_WORKFLOW: {
                type: "workflow",
                name: "maintenance-pg-test",
                worker: "pg-jobs",
                exportName: "MaintenanceWorkflow",
              },
              GAME_SYNC_WORKFLOW: {
                type: "workflow",
                name: "games-pg-test",
                worker: "pg-jobs",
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
                  return new LocalResponse(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
                    headers: { "content-type": "image/jpeg" },
                  });
                if (url.hostname === "api.igdb.com") {
                  const query = await request.text();
                  if (url.pathname === "/v4/popularity_primitives") {
                    const offset = Number(/offset (\d+)/.exec(query)?.[1] ?? 0);
                    return LocalResponse.json(
                      Array.from({ length: 500 }, (_, index) => ({
                        game_id: 1001 + offset + index,
                      })),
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
                            summary: null,
                            genres: [],
                            platforms: [],
                            cover: null,
                          }))
                      : Array.from({ length: 100 }, (_, index) => ({ id: 5001 + index })),
                  );
                }
                return new LocalResponse(null, { status: 502 });
              },
            },
          },
        },
        {
          config: {
            type: "worker",
            name: "stream-fixture",
            compatibilityDate: "2026-09-10",
            manifest: {
              mainModule: "index.js",
              modules: { "index.js": { type: "esm", contents: streamFixture } },
            },
            env: { CREATOR: { type: "json", value: `mytuums-test:${videoId}` } },
          },
        },
      ],
    });
    try {
      await runtime.ready;
      await database.pool.query(
        `insert into environment_identity (id, environment) values (true, 'preview')
         on conflict (id) do update set environment = excluded.environment`,
      );
      const media = await runtime.getR2Bucket("MEDIA", "pg-jobs");
      await media.put("environment.json", JSON.stringify({ environment: "preview" }));
      const workflows = await runtime.getBindings<{
        VIDEO_WORKFLOW: Workflow<{ entityId: string }>;
        MAINTENANCE_WORKFLOW: Workflow<{ entityId: string }>;
        GAME_SYNC_WORKFLOW: Workflow<{ entityId: string }>;
      }>("pg-jobs");

      const video = await workflows.VIDEO_WORKFLOW.create({
        id: `video-${videoId}`,
        params: { entityId: videoId },
      });
      await expect
        .poll(async () => (await video.status()).status, { timeout: 30_000 })
        .toBe("complete");
      expect(
        await database.pool
          .query<{ state: string; post_id: string | null }>(
            "select state, post_id from video where id = $1",
            [videoId],
          )
          .then((result) => result.rows[0]),
      ).toMatchObject({ state: "published", post_id: postId });
      expect(
        await database.pool
          .query<{ content: string }>("select content from post where id = $1", [postId])
          .then((result) => result.rows[0]),
      ).toMatchObject({ content: "From a Postgres Workflow" });

      const maintenanceId = `recover-${Date.now()}`;
      const maintenance = await workflows.MAINTENANCE_WORKFLOW.create({
        id: maintenanceId,
        params: { entityId: maintenanceId },
      });
      await expect
        .poll(async () => (await maintenance.status()).status, { timeout: 60_000 })
        .toBe("complete");

      const gamesId = `games-${Date.now()}`;
      const games = await workflows.GAME_SYNC_WORKFLOW.create({
        id: gamesId,
        params: { entityId: gamesId },
      });
      await expect
        .poll(async () => (await games.status()).status, { timeout: 240_000 })
        .toBe("complete");
      expect(
        await database.pool
          .query<{ n: number }>("select count(*)::int as n from game")
          .then((result) => result.rows[0].n),
      ).toBeGreaterThan(0);
    } finally {
      await runtime.dispose();
      await database.drop();
    }
  }, 300_000);
});
